/**
 * @jest-environment jsdom
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { PrimeReactProvider } from 'primereact/api';
import type { View } from './framework/view';
import type { AggregateDefinition } from './framework/aggregates';
import type { FilterSchema } from './framework/filters';
import { buildInitialFormState, type FilterState } from './framework/state';
import { FilterControl } from './dsl/filterControl';
import { FilterExpr } from './dsl/filterExpr';
import { Hasura } from './framework/graphql';
import { clearFilterFromUrl, setFilterInUrl } from './framework/filter-sharing';
import type { DTVAPI } from './App';

const requests: { document: string; variables: any }[] = [];

jest.mock('./framework/graphql-client', () => ({
    createGraphQLClient: jest.fn(() => ({
        request: jest.fn(async (document: string, variables: any) => {
            requests.push({ document, variables });
            if (document.includes('orders_aggregate')) {
                return { totals: { aggregate: { count: 1 } } };
            }
            return { orders: [{ id: 1, status: 'OPEN' }] };
        })
    }))
}));

import App from './App';
import { buildViewConditions } from './framework/data';
import { waitUntil } from './test/waitUntil';

const statusFilter: FilterSchema = {
    id: 'status',
    label: 'Status',
    expression: FilterExpr.equals({ field: 'status', control: FilterControl.text() }),
    aiGenerated: false
};

const totals: AggregateDefinition = { type: 'aggregate', selectionSet: [{ type: 'valueQuery', field: 'count' }] };

const ordersView: View = {
    title: 'Orders',
    id: 'orders',
    source: { type: 'collection', collectionName: 'orders' },
    paginationKey: 'id',
    boolExpType: 'orders_bool_exp',
    orderByType: '[orders_order_by!]',
    staticConditions: [Hasura.condition('voided', Hasura.eq(false))],
    aggregates: { totals },
    columnDefinitions: [{
        type: 'tableColumn',
        id: 'status',
        name: 'Status',
        data: [{ type: 'valueQuery', field: 'status' }],
        cellRenderer: ({ data }) => `status ${String(data.status)}`
    }],
    filterGroups: [{ name: 'default', label: null, filters: [statusFilter] }]
};

/** A filter state with the status filter set to `status`. */
function statusIs(status: string): FilterState {
    const state: FilterState = new Map([[statusFilter.id, buildInitialFormState(statusFilter.expression)]]);
    const node = state.get(statusFilter.id);
    if (node?.type === 'leaf') node.value = { type: 'value', value: status };
    return state;
}

function mount(onFilterStateChange: (viewId: string, filterState: FilterState) => void) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const apiRef = React.createRef<DTVAPI | null>() as React.RefObject<DTVAPI | null>;
    const render = async () => {
        await act(async () => {
            root.render(React.createElement(PrimeReactProvider, {
                value: {},
                children: React.createElement(App, {
                    graphqlHost: 'http://example.com/graphql',
                    requestHeaders: {},
                    showViewsMenu: false,
                    showViewTitle: false,
                    views: [ordersView],
                    syncFilterStateToUrl: false,
                    apiRef,
                    onFilterStateChange
                })
            }));
        });
    };
    const unmount = async () => {
        await act(async () => { root.unmount(); });
        container.remove();
    };
    return { container, render, unmount, apiRef };
}

const rowRequests = () => requests.filter(request => 'paginationCondition' in request.variables);
const aggregateRequests = () => requests.filter(request => request.document.includes('orders_aggregate'));

describe('App onFilterStateChange', () => {
    beforeEach(() => {
        requests.length = 0;
        localStorage.clear();
        clearFilterFromUrl();
    });

    it('reports the applied filters, from which buildViewConditions builds the where the rows and aggregates use', async () => {
        setFilterInUrl(ordersView, statusIs('OPEN'));
        const onFilterStateChange = jest.fn<(viewId: string, filterState: FilterState) => void>();
        const { render, unmount } = mount(onFilterStateChange);

        await render();
        await waitUntil(() => rowRequests().length > 0 && aggregateRequests().length > 0, { description: 'the rows and aggregates requests' });

        expect(onFilterStateChange).toHaveBeenCalledTimes(1);
        const [viewId, filterState] = onFilterStateChange.mock.calls[0]!;
        expect(viewId).toBe('orders');

        const where = buildViewConditions(ordersView, filterState);
        expect(where).toEqual({ _and: [{ status: { _eq: 'OPEN' } }, { voided: { _eq: false } }] });
        expect(rowRequests()[0]?.variables.conditions).toEqual(where);
        expect(aggregateRequests()[0]?.variables.conditions).toEqual(where);

        await unmount();
    });

    it('lets the host leave a filter out of its own query by leaving it out of the filter state', async () => {
        setFilterInUrl(ordersView, statusIs('OPEN'));
        const onFilterStateChange = jest.fn<(viewId: string, filterState: FilterState) => void>();
        const { render, unmount } = mount(onFilterStateChange);

        await render();
        await waitUntil(() => onFilterStateChange.mock.calls.length > 0, { description: 'the applied filters' });

        const withoutStatus = new Map(onFilterStateChange.mock.calls[0]![1]);
        withoutStatus.delete(statusFilter.id);
        expect(buildViewConditions(ordersView, withoutStatus)).toEqual({ voided: { _eq: false } });

        await unmount();
    });

    it('does not report the same filters again when the rows are read again', async () => {
        const onFilterStateChange = jest.fn<(viewId: string, filterState: FilterState) => void>();
        const { render, unmount, apiRef } = mount(onFilterStateChange);

        await render();
        await waitUntil(() => rowRequests().length > 0, { description: 'the rows' });
        const calls = onFilterStateChange.mock.calls.length;
        expect(calls).toBe(1);
        expect(buildViewConditions(ordersView, onFilterStateChange.mock.calls[0]![1])).toEqual({ voided: { _eq: false } });

        await act(async () => { apiRef.current?.fetchData(); });
        await waitUntil(() => rowRequests().length > 1, { description: 'the rows read again' });
        expect(onFilterStateChange).toHaveBeenCalledTimes(calls);

        await unmount();
    });
});
