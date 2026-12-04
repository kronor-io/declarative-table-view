import { buildHasuraConditions, Hasura, hasuraFilterExpressionToObject, HasuraOrderBy, type HasuraFilterExpression, type HasuraFilterObject } from '../framework/graphql';
import { getViewRootFieldName, View } from '../framework/view';
import type { ColumnDefinition, ColumnId, FieldQuery, Query } from '../framework/column-definition';
import { FilterState } from './state';
import { isOrderDirection, type OrderDirection } from './order-direction';
import type { DataOrdering } from './data-ordering';
import { FetchError, toFetchError } from './fetch-error';
import type { GraphQLClient } from './graphql-client';

export type FlattenedDataRow = Record<ColumnId, Record<string, unknown>>;

export interface FetchDataResult {
    rows: Record<string, unknown>[]; // Fetched rows from the query
    flattenedRows: FlattenedDataRow[]; // Rows flattened according to column definitions
}

export type PaginationCursor = Record<string, unknown> | null;

function splitFieldPath(field: string): string[] {
    return field.split('.').filter(Boolean);
}

function flattenOrderBy(orderBy: HasuraOrderBy, path: string[] = []): DataOrdering[] {
    return Object.entries(orderBy).flatMap(([field, value]) => {
        const nextPath = [...path, field];

        if (isOrderDirection(value)) {
            return [{ field: nextPath.join('.'), direction: value }];
        }

        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
            throw new Error(`Invalid staticOrdering direction for field "${nextPath.join('.')}"`);
        }

        return flattenOrderBy(value, nextPath);
    });
}

function buildNestedOrderBy(field: string, direction: OrderDirection): HasuraOrderBy {
    return splitFieldPath(field)
        .reverse()
        .reduce<HasuraOrderBy | OrderDirection>((acc, pathPart) => ({ [pathPart]: acc }), direction) as HasuraOrderBy;
}

function fieldPathToFieldQuery(field: string): FieldQuery {
    const [head, ...tail] = splitFieldPath(field);

    if (!head) {
        return { type: 'valueQuery', field };
    }

    if (tail.length === 0) {
        return { type: 'valueQuery', field: head };
    }

    const buildNestedFieldQuery = (fieldName: string, remainingPath: string[]): Query => {
        const [nextField, ...nextTail] = remainingPath;

        return {
            type: 'objectQuery',
            field: fieldName,
            selectionSet: nextTail.length === 0
                ? [{ type: 'valueQuery', field: nextField }]
                : [buildNestedFieldQuery(nextField, nextTail)]
        };
    };

    return buildNestedFieldQuery(head, tail);
}

function hasKey<K extends string | number | symbol, T extends { [key in K]: unknown[] }>(obj: unknown, key: K): obj is T {
    return typeof obj === 'object' && obj !== null && key in obj && Array.isArray((obj as T)[key]);
}

// Helper to build the GraphQL variables object for a data fetch.
// Extracted from fetchData for reuse (e.g., custom actions, debugging, or tests).
// It composes:
//  - conditions: user filter conditions merged with staticConditions (if any)
//  - paginationCondition: isolated cursor condition so the cursor value is parameterized separately
//  - rowLimit: result size cap
//  - orderBy: the ordering the user sorted by (when any) followed by the view's static
//    ordering and a unique paginationKey tie-breaker
function getPaginationOrderings(view: View, activeOrdering?: DataOrdering | null): DataOrdering[] {
    const staticOrderings = (view.staticOrdering ?? []).flatMap(ordering => flattenOrderBy(ordering));
    // staticOrdering always applies. A column the user sorted leads, and static entries
    // trail it as tie-breakers — except one for the same field, whose direction the user
    // has just superseded.
    const orderings = activeOrdering
        ? [activeOrdering, ...staticOrderings.filter(ordering => ordering.field !== activeOrdering.field)]
        : staticOrderings;
    const hasPaginationKeyOrdering = orderings.some(ordering => ordering.field === view.paginationKey);

    if (!hasPaginationKeyOrdering) {
        orderings.push({
            field: view.paginationKey,
            direction: view.paginationDirection ?? 'DESC'
        });
    }

    return orderings;
}

export function getPaginationCursorValue(cursor: PaginationCursor, field: string): unknown {
    if (cursor === null) return undefined;

    let currentValue: unknown = cursor;
    for (const pathPart of splitFieldPath(field)) {
        if (currentValue === null) return null;
        if (typeof currentValue !== 'object' || !(pathPart in currentValue)) {
            throw new Error(`Cannot build pagination cursor: missing value for ordered field "${field}"`);
        }
        currentValue = (currentValue as Record<string, unknown>)[pathPart];
    }

    return currentValue;
}

function buildCursorEqualityCondition(ordering: DataOrdering, cursor: PaginationCursor) {
    const cursorValue = getPaginationCursorValue(cursor, ordering.field);

    return cursorValue === null
        ? Hasura.condition(ordering.field, Hasura.isNull(true))
        : Hasura.condition(ordering.field, Hasura.eq(cursorValue));
}

function buildCursorAfterCondition(ordering: DataOrdering, cursor: PaginationCursor) {
    const cursorValue = getPaginationCursorValue(cursor, ordering.field);

    // Hasura/Postgres comparisons do not support keyset boundaries like _lt/_gt: null.
    // For plain ASC/DESC ordering, Hasura follows Postgres' default null placement:
    // ASC puts nulls last, DESC puts nulls first. Encode those page boundaries with
    // isNull checks instead of comparing against null directly.
    if (cursorValue === null) {
        return ordering.direction === 'DESC'
            ? Hasura.condition(ordering.field, Hasura.isNull(false))
            : null;
    }

    if (ordering.direction === 'ASC') {
        return Hasura.or(
            Hasura.condition(ordering.field, Hasura.gt(cursorValue)),
            Hasura.condition(ordering.field, Hasura.isNull(true))
        );
    }

    return Hasura.condition(ordering.field, Hasura.lt(cursorValue));
}

function buildImpossibleCondition(view: View) {
    return Hasura.and(
        Hasura.condition(view.paginationKey, Hasura.isNull(true)),
        Hasura.condition(view.paginationKey, Hasura.isNull(false))
    );
}

function buildPaginationCondition(view: View, cursor: PaginationCursor, activeOrdering?: DataOrdering | null) {
    if (cursor === null) return Hasura.empty();

    const orderings = getPaginationOrderings(view, activeOrdering);
    const branches = orderings.flatMap((ordering, index) => {
        const afterCondition = buildCursorAfterCondition(ordering, cursor);
        // A null ASC cursor is already in the final null segment for this field, so
        // there is no "after" branch at this level. Later tie-breaker fields may
        // still produce branches while previous fields stay equal.
        if (afterCondition === null) return [];

        const equalityConditions = orderings.slice(0, index).map(previousOrdering =>
            buildCursorEqualityCondition(previousOrdering, cursor)
        );

        return [Hasura.and(
            ...equalityConditions,
            afterCondition
        )];
    });

    if (branches.length === 0) {
        // Returning an empty pagination condition would mean "no cursor" and fetch the
        // first page again. When the cursor is already at the end of the ordered keyspace,
        // return a valid boolean expression that cannot match any row instead.
        return buildImpossibleCondition(view);
    }

    return Hasura.or(...branches);
}

function buildOrderBy(view: View, activeOrdering?: DataOrdering | null): HasuraOrderBy[] {
    return getPaginationOrderings(view, activeOrdering).map(ordering => buildNestedOrderBy(ordering.field, ordering.direction));
}

export function getPaginationOrderFieldQueries(view: View): FieldQuery[] {
    const fields = new Set(getPaginationOrderings(view).map(ordering => ordering.field));
    fields.delete(view.paginationKey);

    return Array.from(fields).map(field => fieldPathToFieldQuery(field));
}

/** The rows `filterState` matches in `view`: the user's filters and the view's static conditions. */
export function buildConditionsExpression(view: View, filterState: FilterState): HasuraFilterExpression {
    const conditionsExpr = buildHasuraConditions(filterState, view.filterGroups);

    return view.staticConditions && view.staticConditions.length > 0
        ? Hasura.and(conditionsExpr, ...view.staticConditions)
        : conditionsExpr;
}

/**
 * The `where` a view's rows and aggregates are read with for `filterState`: its filters'
 * conditions and the view's static conditions. A host that reads the same rows with a query of
 * its own builds its `where` with this, from the filter state `onFilterStateChange` reports,
 * leaving out of it the filters its query does not follow.
 */
export function buildViewConditions(view: View, filterState: FilterState): HasuraFilterObject {
    return hasuraFilterExpressionToObject(buildConditionsExpression(view, filterState));
}

export const buildGraphQLQueryVariables = (
    view: View,
    filterState: FilterState,
    rowLimit: number,
    cursor: PaginationCursor,
    ordering?: DataOrdering | null
) => {
    const paginationConditionExpr = buildPaginationCondition(view, cursor, ordering);
    const orderBy = buildOrderBy(view, ordering);

    return {
        conditions: buildViewConditions(view, filterState),
        paginationCondition: hasuraFilterExpressionToObject(paginationConditionExpr),
        rowLimit,
        orderBy
    };
};

export const fetchData = async ({
    client,
    view,
    query,
    filterState,
    rowLimit,
    cursor,
    ordering,
    signal
}: {
    client: GraphQLClient;
    view: View;
    query: string;
    filterState: FilterState;
    rowLimit: number;
    cursor: PaginationCursor;
    ordering?: DataOrdering | null;
    /**
     * Cancels the request. Once it is aborted, fetchData rejects with an AbortError
     * instead of returning rows, even when the response has already arrived.
     */
    signal?: AbortSignal;
}): Promise<FetchDataResult> => {
    // Failures reject with a FetchError that says what kind they are, so a failed request
    // is never mistaken for one that found no rows. Aborts reject with the signal's
    // AbortError, whatever error the fetch implementation raised, so callers can skip
    // response handling.
    const internal = (error: unknown) => {
        signal?.throwIfAborted();
        return error instanceof FetchError
            ? error
            : new FetchError({ kind: 'internal', message: error instanceof Error ? error.message : String(error) }, { cause: error });
    };

    let variables: ReturnType<typeof buildGraphQLQueryVariables>;
    try {
        variables = buildGraphQLQueryVariables(view, filterState, rowLimit, cursor, ordering);
    } catch (error) {
        throw internal(error);
    }

    let response: unknown;
    try {
        // The client applies the host's request headers
        response = await client.request(query, variables, { signal });
    } catch (error) {
        signal?.throwIfAborted();
        throw toFetchError(error);
    }

    // The response may have arrived just before the request was aborted; discard it
    signal?.throwIfAborted();

    const rootFieldName = getViewRootFieldName(view);
    if (!hasKey(response, rootFieldName)) {
        // The response is the cause: logged with the error, it shows what arrived instead
        throw new FetchError({ kind: 'unexpectedResponse', message: `The response has no rows at "${rootFieldName}"` }, { cause: response });
    }

    const rowsFetched = response[rootFieldName] as Record<string, unknown>[];
    try {
        // Flatten the data before returning
        return {
            rows: rowsFetched,
            flattenedRows: flattenFields(rowsFetched, view.columnDefinitions)
        };
    } catch (error) {
        throw internal(error);
    }
};

// Whether fetchData rejected because its request was aborted
export const isAbortError = (error: unknown): boolean =>
    error instanceof DOMException && error.name === 'AbortError';

// Applies flattenColumnFields to all rows for all columns
export const flattenFields = (
    rows: Record<string, unknown>[],
    columns: ColumnDefinition[]
): FlattenedDataRow[] => {
    return rows.map(row => {
        return Object.fromEntries(
            columns.map(column => [column.id, flattenColumnFields(row, column)])
        ) as FlattenedDataRow;
    });
};

export const flattenFieldQueries = (row: Record<string, unknown>, fieldQueries: readonly FieldQuery[]) => {
    // Build a per-column cell data object that includes ONLY the fields requested
    // by the column's FieldQuery definitions. We preserve nested object structure
    // (customer.name -> { customer: { name } }) but do not create dot-key strings.
    // For queries that target nested paths we currently copy the entire nested
    // object at the root level (e.g. both customer.name and customer.email simply
    // copy row.customer). This keeps renderers that expect combined nested data working.
    // For alias fields we prefer the alias value already present in the row (as returned
    // by GraphQL). If missing, we derive it from the underlying field query.

    const cellData: Record<string, unknown> = {};

    function getUnderlyingValue(fq: FieldQuery): unknown {
        switch (fq.type) {
            case 'fieldAlias': {
                // Prefer alias value if already present
                if (row[fq.alias] !== undefined) return row[fq.alias];
                return getUnderlyingValue(fq.field);
            }
            case 'valueQuery':
            case 'objectQuery':
            case 'arrayQuery':
                return row[fq.field];
            default:
                return undefined;
        }
    }

    function processFieldQuery(fq: FieldQuery) {
        if (fq.type === 'fieldAlias') {
            const alias = fq.alias;
            if (row[alias] !== undefined) {
                cellData[alias] = row[alias];
            } else {
                const derived = getUnderlyingValue(fq.field);
                if (derived !== undefined) cellData[alias] = derived;
            }
            return;
        }
        if (fq.type === 'valueQuery' || fq.type === 'objectQuery' || fq.type === 'arrayQuery') {
            if (row[fq.field] !== undefined) {
                cellData[fq.field] = row[fq.field];
            }
        }
    }

    fieldQueries.forEach(processFieldQuery);
    return cellData;
};

// Helper to extract field values for a column from a row
export const flattenColumnFields = (row: Record<string, unknown>, column: ColumnDefinition) => {
    return flattenFieldQueries(row, column.data);
};
