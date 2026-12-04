# Declarative Table View System

A React + TypeScript library for building schema-driven, declarative table views with advanced filtering, data fetching, and AI-assisted filter generation.

It is one package of the [declarative-table-view](../../README.md) monorepo, and builds on
[`@kronor/hasura-graphql`](../hasura-graphql) for its GraphQL/Hasura AST layer: Hasura filter
expressions, query documents and the row-typed query DSL all come from there.

## Library Consumption

You can consume the `App` component as a library bundle with embedded styles (Tailwind + PrimeReact + PrimeIcons) without importing separate CSS files.

### Build the library

```sh
npm run build:lib
```

Outputs:
- `dist/index.es.js` (ES module bundle with runtime-injected CSS)
- `dist/types` (Type declarations, root `index.d.ts`)

### Import in your application

```ts
import { App } from '@kronor/dtv';
import type { AppProps } from '@kronor/dtv';
```

All required styles are injected automatically via the JS bundle (using `vite-plugin-css-injected-by-js`).

### Runtime Options (AppProps)
Key props you can pass to `App` (or via `dtv.renderTableView` in `main.tsx`):

- `graphqlHost` / `requestHeaders`: GraphQL endpoint + HTTP headers. Pass `{}` when no custom headers are needed.
- `aiIntegration`: AI provider used by the AI Filter Assistant. Either the built-in Gemini integration, `{ type: 'builtInGemini', geminiApiKey }`, or a custom provider (e.g. AWS Bedrock), `{ type: 'custom', requestAiFilter }`. The `requestAiFilter` function receives `{ prompt, filterGroups, userPrompt }` — where `prompt` is the fully-built prompt — and must return the model response: either the raw text containing a JSON object mapping filter IDs to `FilterFormState`, or that object already parsed.
- `viewsJson`: JSON string array of view definitions (each view.json parsed at runtime). `views` takes them already parsed instead. When the selected view's source, function arguments, `staticConditions` or `staticOrdering` change, the table asks for its first page again and clears the row selection; filters, ordering and rows per page stay.
- `showViewsMenu`: Toggle the views dropdown menu (default: `false`).
- `showViewTitle`: Toggle the view title heading (default: `false`).
- `showCsvExportButton`: Toggle the "Export page to CSV" button (default: `false`). When enabled, current page rows are exported using PrimeReact's built-in DataTable CSV exporter.
- `showPopoutButton`: Toggle the Popout button that opens the table view in a fullscreen overlay (default: `true`). Set to `false` to suppress this UI in embedded contexts.
- `externalRuntime`: Provide a runtime override for cell renderers / query transforms.
- `syncFilterStateToUrl`: Persist applied filter state into the `dtv-filter-state` URL param (default: `false`).
- `actions`: Buttons added to the toolbar after the built-in ones (`ActionDefinition[]`). An action's `onClick` gets an `ActionAPI`: the view, the draft filter state, the selected rows, the rows on screen (`shownRows`), `setFilterState`/`applyFilters`/`refetch`, `showToast`, query builders and user data. While its promise is pending, the button shows the action running and cannot be clicked again. Each action has an `id`, unique among the table's actions: analytics name the action by it, and `apiRef.current.runAction` finds it by it.
- `apiRef`: A React ref that DTV sets to its imperative API (`DTVAPI`) while the table is mounted:
  - `fetchData()`: asks for the page the user is on again, e.g. after a mutation elsewhere.
  - `rowSelection.reset()`: clears the row selection.
  - `rowExpansion.collapseAll()` / `expandAll()` / `reset()`: collapses or expands the rows on the current page; `reset` collapses them.
  - `runAction(id)`: runs the action with that `id` as a click on its button would, for a host that starts an action from a control of its own, e.g. with the toolbar hidden. The button shows it running, a run while it is running or disabled does nothing, and it reports the same analytics and failure toast. Does nothing, with a warning, for an id no action has.
  - `getAggregates()`: the states of the selected view's aggregates, by name (see `docs/aggregates.md`).
- `onAggregatesChange(viewId, aggregates)`: called with the states of the selected view's aggregates whenever one changes (see `docs/aggregates.md`).
- `onFilterStateChange(viewId, filterState)`: called with the selected view's applied filter state whenever it changes. With `buildViewConditions(view, filterState)` it builds the `where` the rows are read with, for a query of the host's own over the same rows (see `docs/aggregates.md`).

Example:
```ts
dtv.renderTableView('root', {
  graphqlHost: 'https://example/graphql',
  requestHeaders: { Authorization: 'Bearer token' },
  aiIntegration: { type: 'builtInGemini', geminiApiKey: 'gemini-key' },
  viewsJson: JSON.stringify([myViewJson]),
  showViewTitle: true,
  showCsvExportButton: true,
  syncFilterStateToUrl: true
});
```

### Peer Dependencies

React and ReactDOM 19 are peer dependencies; ensure they are installed in the host project.

## Project Overview
- **Framework:** React, TypeScript, Vite
- **Testing:** Jest (unit), Playwright (E2E)
- **Core Domain:** Declarative, schema-driven table view system for filtering, displaying, and interacting with data collections.
- **Key Directories:**
  - `src/framework/`: Table/view schema, filter logic, state, and data fetching.
  - `src/components/`: UI components, including filter forms, AI assistant, and table rendering.
  - `src/views/`: View definitions, each exporting a `View` object with schema, columns, and query config.
  - `src/dsl/`: Authoring helpers for views, columns and filters. Query/Hasura builders are
    re-exported from `@kronor/hasura-graphql`.

## Key Patterns & Conventions
- **Filter Schema:** Filters are defined in `FilterFieldSchema` objects. Each filter requires an `aiGenerated: boolean` field. See `src/framework/filters.ts` for types and helpers.
- **AI Integration:** The AI assistant (see `src/components/AIAssistantForm.tsx` and `src/components/aiAssistant.ts`) can generate filters, which must set `aiGenerated: true`.
- **View Registration:** Each view (e.g., `paymentRequest.tsx`) exports a `View` object with a `filterSchema`, `columnDefinitions`, and a GraphQL query.
- **Type Safety:** All filter and view schemas are strongly typed. When adding new filters, always specify all required fields.
- **App State Before Effects:** The table's state and its effects live in `src/framework/state/app-state.ts`: messages, pure transitions, and the commands `useAppState` runs (requests, user data writes, analytics, toolbar actions). Before adding a `useEffect`, `useLayoutEffect`, ref or `useState` to `App.tsx` for table behaviour, consider a message and a command instead. Transitions are tested as plain functions in `app-state.test.ts`, messages are handled in the order they are sent, and `useAppState` already hands commands the values of the latest render, which is what refs in `App.tsx` usually work around. `DTVAPI.runAction` is an example: a first version kept the running actions in refs and set the API in a layout effect, and as `actionRequested`/`actionEnded` and a `runAction` command it needs neither. Effects in `App.tsx` are for what the state cannot own, such as the DOM.

## Integration & Data Flow
- Data is fetched via GraphQL with DTV's own `fetch`-based client (see `src/framework/graphql-client.ts` and `src/framework/data.ts`).
- Views define their own GraphQL queries and filter schemas.
- Filter expressions are serialized/deserialized using helpers in `src/framework/filters.ts`.
 - Unified URL Filter Param: Both share links and persistence use a single base64 URL-safe encoded parameter `dtv-filter-state`. Enable syncing by passing `syncFilterStateToUrl: true` to `dtv.renderTableView` (or `?sync-filter-state-to-url=true` in dev). The param is updated only when filters are applied (not on every change). It names the view the filter state belongs to, so a shared link opens that view. When disabled, a one-off link is consumed (param removed after load).

## Features

Core runtime capabilities:

- Schema-driven column + filter definitions (JSON or TSX view formats).
- AI assistant to generate filters (`AIAssistantForm`).
- Cursor-based pagination with Previous / Next navigation.
- Header-click ordering backed by GraphQL `order_by`, with one removable sortable header at a time. The ordering is kept in the user's data per view, and the view starts from it; users can turn that off per view under preferences ("Persist sorting for this view").
- Adjustable page size via "Rows per page" selector (10, 20, 50, 100). Changing the page size resets pagination and refetches from the first page.
- Saved filters (local persistence + shareable URL encoding).
- Optional CSV export of current page rows.
- Popout (fullscreen overlay) rendering of the table view.

## Development

### Install dependencies
Run from the monorepo root; npm links the workspace packages together.
```sh
npm install
```

### Environment Variables
Create a `.env.development` file in the project root to set environment variables for local development (e.g., API endpoints, feature flags, secrets).

Example:
```env
VITE_GRAPHQL_HOST=https://your-graphql-host.example.com
VITE_REQUEST_HEADERS={"Authorization":"Bearer your-token-here"}
VITE_GEMINI_API_KEY=your-gemini-api-key-here
```

### Start development server
```sh
npm run dev
```

### Run unit tests
```sh
npm run test-unit
npm run test-unit:cli
```

### Run E2E tests (Playwright)
```sh
npm test
# or
npm run test
```

## Type Generation (CLI)

DTV ships a CLI command for generating TypeScript types from a Hasura GraphQL schema:

- See `docs/typegen.md`
- Once a view has its generated row type, its columns and filters are checked against it —
  see `docs/api/row-typed-views.md`

## Aggregates

A view can declare named Hasura aggregates over the rows its filters match (`aggregates`), for
totals in column footers, shares of a total in cells, the row count in the pager and the host.
See `docs/aggregates.md`.

## View Migrations (CLI)

Users' saved filters and settings are stored against a view's definition. `dtv definitions snapshot`
snapshots definitions and writes the migrations their stored data needs when they change;
`dtv definitions check` fails CI when a change has none. See `docs/view-migrations.md`.

## Analytics

`analytics={{ onEvent }}` reports what users do in a table, how long its requests take, and
what fails, as typed events for the app to store. `docs/analytics.md` describes every event and
its fields, how events relate, and how to read old ones against a changed view definition.

## Release Process

Releases are driven from the monorepo root, one package at a time. See the
[root README](../../README.md#releasing) for the full flow.

```sh
npm run release -- --package=dtv     # from the repo root; --package=dtv is the default
```

The script lints, builds and tests the whole workspace, builds the library
bundle, then bumps, tags (`v<version>`), pushes and publishes.

### Options / Flags
```sh
npm run release -- --type=minor      # Non-interactive minor release
npm run release -- --dry             # Run validations only; skip version/tag/publish
npm run release -- --skip-e2e        # Skip Playwright tests (use sparingly)
npm run release -- --skip-unit       # Skip Jest tests (NOT recommended)
npm run release -- --allow-dirty     # Allow running with uncommitted changes (avoids safety check)
```

### Requirements
- You must be authenticated with npm (`npm login`).
- Git working tree must be clean (unless using `--allow-dirty`).
- CI should pass for the commit you are releasing.
- If `@kronor/hasura-graphql` changed, release it first
  (`npm run release -- --package=hasura-graphql`). A dtv release aborts when its
  declared dependency range has no published match.

Use `--dry` first if you want to verify everything without changing the version or publishing.
