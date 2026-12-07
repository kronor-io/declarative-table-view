/**
 * @jest-environment jsdom
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { PrimeReactProvider } from 'primereact/api';
import type { View } from './framework/view';

// What the server holds for the one row: the host changes it between fetches
let account = { accountNr: '1903_11' };
let description = 'base account';

jest.mock('./framework/graphql-client', () => {
    return {
        createGraphQLClient: jest.fn(() => ({
            request: jest.fn(async () => ({ configAccounts: [{ id: 1, description, account }] }))
        }))
    };
});

import App, { type DTVAPI } from './App';
import { waitUntil } from './test/waitUntil';

const views: View[] = [{
    title: 'Config accounts',
    id: 'config-accounts',
    source: { type: 'collection', collectionName: 'configAccounts' },
    paginationKey: 'id',
    boolExpType: 'ConfigAccountBoolExp',
    orderByType: '[ConfigAccountOrderBy!]',
    columnDefinitions: [
        {
            type: 'tableColumn',
            id: 'description',
            name: 'Description',
            data: [{ type: 'valueQuery', field: 'description' }],
            cellRenderer: ({ data }) => `description ${String(data.description)}`
        },
        {
            type: 'tableColumn',
            id: 'account',
            name: 'Account',
            data: [{ type: 'objectQuery', field: 'account', selectionSet: [{ type: 'valueQuery', field: 'accountNr' }] }],
            cellRenderer: ({ data }) => `account ${String((data.account as { accountNr: string } | null)?.accountNr)}`
        }
    ],
    filterGroups: [{ name: 'default', label: null, filters: [] }]
}];

function mount() {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const apiRef = React.createRef<DTVAPI | null>();
    const render = async () => {
        await act(async () => {
            root.render(React.createElement(PrimeReactProvider, {
                value: {},
                children: React.createElement(App, {
                    graphqlHost: 'http://example.com/graphql',
                    requestHeaders: {},
                    showViewsMenu: false,
                    showViewTitle: false,
                    views,
                    syncFilterStateToUrl: false,
                    rowSelection: { rowSelectionType: 'none' },
                    apiRef
                })
            }));
        });
    };
    const unmount = async () => {
        await act(async () => {
            root.unmount();
        });
        container.remove();
    };
    return { container, apiRef, render, unmount };
}

describe('App when the rows are fetched again', () => {
    beforeEach(() => {
        account = { accountNr: '1903_11' };
        description = 'base account';
        localStorage.clear();
    });

    it('shows a value the server changed inside an object a column reads', async () => {
        const { container, apiRef, render, unmount } = mount();
        const text = () => container.textContent ?? '';

        await render();
        await waitUntil(() => text().includes('account 1903_11'), { description: 'the first account' });

        // The user saved the row: only the nested account changed
        account = { accountNr: '1978' };
        await act(async () => {
            apiRef.current?.fetchData();
        });
        await waitUntil(() => text().includes('account 1978'), { description: 'the saved account' });
        expect(text()).not.toContain('account 1903_11');

        // And a flat value still shows when it changes
        description = 'reimbursement account';
        await act(async () => {
            apiRef.current?.fetchData();
        });
        await waitUntil(() => text().includes('description reimbursement account'), { description: 'the saved description' });

        await unmount();
    });
});
