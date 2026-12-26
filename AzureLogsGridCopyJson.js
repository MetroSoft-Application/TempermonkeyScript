// ==UserScript==
// @name         Azure Portal ログ検索グリッド JSONコピー
// @namespace    https://portal.azure.com/
// @version      1.2.0
// @description  Azure Portalのログ検索結果グリッドの全件または選択行をJSONでクリップボードにコピーします
// @match        https://*.reactblade.portal.azure.net/*
// @grant        GM_addStyle
// @grant        GM_setClipboard
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // グリッドはポータル本体ではなく、別オリジンのiframe内に描画される
    const doc = unsafeWindow.document;
    const TOOLBAR_ID = 'azure-logs-copy-json-toolbar';
    const SELECTED_CLASS = 'azure-logs-copy-json-selected';
    const ALL_LABEL = '全件JSONコピー';
    const RANGE_LABEL = '選択行JSONコピー';
    const POSITION_INTERVAL_MS = 500;
    const MESSAGE_MS = 3000;
    const RENDER_WAIT_MS = 60;

    let busy = false;
    let toolbar = null;
    // 行単位の選択範囲: { grid, anchor, focus }。anchorとfocusは表示上の行番号
    let selection = null;
    let dragging = false;
    let highlightRequested = false;

    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    // 表示中の最も外側のグリッドを取得する(行展開で現れる入れ子のグリッドは除外)
    function findGrid() {
        return [...doc.querySelectorAll('.ag-root-wrapper')].find(element => {
            const rect = element.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 &&
                !element.parentElement.closest('.ag-root-wrapper');
        }) || null;
    }

    // Reactの内部ツリーを親方向にたどり、AgGridReactが保持するAPIを探す
    function findGridApi(grid) {
        for (let element = grid; element; element = element.parentElement) {
            const key = Object.keys(element).find(name =>
                name.startsWith('__reactFiber$') || name.startsWith('__reactInternalInstance$'));
            if (!key) {
                continue;
            }
            for (let fiber = element[key]; fiber; fiber = fiber.return) {
                const instance = fiber.stateNode;
                if (typeof instance?.api?.forEachNodeAfterFilterAndSort === 'function') {
                    return { api: instance.api, columnApi: instance.columnApi };
                }
            }
            return null;
        }
        return null;
    }

    // 見出しがない列は列IDを名前に使い、ag-Gridが自動生成する操作列は空文字を返して対象外にする
    function getColumnName(headerText, columnId) {
        return (headerText || '').trim() || (columnId.startsWith('ag-Grid-') ? '' : columnId);
    }

    // 列名が重複した場合は連番を付け、値の上書きを防ぐ
    function createUniqueNames(names) {
        const used = new Set();
        return names.map(name => {
            let unique = name;
            for (let i = 2; used.has(unique); i++) {
                unique = `${name}_${i}`;
            }
            used.add(unique);
            return unique;
        });
    }

    function getColumnSource({ api, columnApi }) {
        return typeof api.getAllDisplayedColumns === 'function' ? api : columnApi;
    }

    function getRowRange({ anchor, focus }) {
        return [Math.min(anchor, focus), Math.max(anchor, focus)];
    }

    function toRecord(names, values) {
        return Object.fromEntries(names.map((name, i) => [name, values[i] ?? null]));
    }

    // JSON形式の文字列(customDimensionsなど)を、入れ子の内側までオブジェクトや配列に展開する
    function expandJson(value) {
        if (typeof value === 'string' && /^\s*[{[]/.test(value)) {
            try {
                return expandJson(JSON.parse(value, keepLargeInteger));
            } catch {
                return value;
            }
        }
        if (Array.isArray(value)) {
            return value.map(expandJson);
        }
        if (Object.prototype.toString.call(value) === '[object Object]') {
            return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expandJson(item)]));
        }
        return value;
    }

    // 数値として正確に扱えない桁数の整数は、値が変わらないよう元の表記の文字列にする
    function keepLargeInteger(key, value, context) {
        const isInexact = Number.isInteger(value) && !Number.isSafeInteger(value);
        return isInexact && context?.source ? context.source : value;
    }

    // 絞り込みと並べ替えを反映した行を、表示中の列だけ取得する(rangeがあれば選択行のみ)
    function readFromApi(source, range) {
        const { api } = source;
        const columnSource = getColumnSource(source);
        const columns = columnSource.getAllDisplayedColumns()
            .map(column => ({
                column,
                name: getColumnName(columnSource.getDisplayNameForColumn(column, 'header'), column.getColId())
            }))
            .filter(({ name }) => name);
        if (columns.length === 0) {
            throw new Error('列が見つかりません');
        }
        const names = createUniqueNames(columns.map(({ name }) => name));
        const getValue = typeof api.getCellValue === 'function'
            ? (rowNode, colKey) => api.getCellValue({ rowNode, colKey })
            : (rowNode, colKey) => api.getValue(colKey, rowNode);

        const rows = [];
        let skipped = 0;
        const addRow = node => {
            if (node?.detail) {
                return;
            }
            if (node?.data) {
                rows.push(toRecord(names, columns.map(({ column }) => getValue(node, column))));
            } else {
                skipped++;
            }
        };
        if (range) {
            const [first, last] = getRowRange(range);
            for (let index = first; index <= last; index++) {
                addRow(api.getDisplayedRowAtIndex(index));
            }
        } else {
            api.forEachNodeAfterFilterAndSort(addRow);
        }
        return { rows, note: skipped > 0 ? ` (データのない${skipped}行を除外)` : '' };
    }

    // 仮想スクロールで未描画の行と列があるため、縦横にスクロールしながら読み取る
    async function readFromScreen(grid, range) {
        const vertical = grid.querySelector('.ag-body-viewport');
        const horizontal = grid.querySelector('.ag-center-cols-viewport');
        if (!vertical || !horizontal) {
            throw new Error('グリッドの表示領域が見つかりません');
        }

        const [first, last] = range ? getRowRange(range) : [0, Infinity];
        const headers = new Map();
        const cells = new Map();
        // 行展開の詳細など、データ行ではない行の番号
        const fullWidthRows = new Set();
        // 先頭行と末尾行の番号。行全体を収める要素の上端・下端に接する行を読み取った時点で確定する
        let start = range ? first : null;
        let end = range ? last : null;

        const collect = () => {
            for (const header of grid.querySelectorAll('.ag-header-cell[col-id]')) {
                if (header.closest('.ag-root-wrapper') !== grid) {
                    continue;
                }
                const columnId = header.getAttribute('col-id');
                const name = getColumnName(header.querySelector('.ag-header-cell-text')?.textContent, columnId);
                if (name) {
                    headers.set(columnId, {
                        name,
                        order: Number(header.getAttribute('aria-colindex'))
                    });
                }
            }
            const area = vertical.querySelector('.ag-center-cols-container')?.getBoundingClientRect();
            for (const row of grid.querySelectorAll('.ag-row[row-index]')) {
                if (row.closest('.ag-root-wrapper') !== grid || !/^\d+$/.test(row.getAttribute('row-index'))) {
                    continue;
                }
                const index = Number(row.getAttribute('row-index'));
                if (!range && area) {
                    const rect = row.getBoundingClientRect();
                    start = rect.top <= area.top + 2 ? index : start;
                    end = rect.bottom >= area.bottom - 2 ? index : end;
                }
                if (row.classList.contains('ag-full-width-row')) {
                    fullWidthRows.add(index);
                    continue;
                }
                if (!cells.has(index)) {
                    cells.set(index, new Map());
                }
                for (const cell of row.querySelectorAll('.ag-cell[col-id]')) {
                    cells.get(index).set(cell.getAttribute('col-id'), cell.textContent.trim());
                }
            }
        };

        // 指定方向の先頭から末尾まで、表示領域の8割ずつ移動する。actionがtrueを返したら打ち切る
        // 利用者のスクロールで読み飛ばさないよう、移動先は現在位置ではなく変数から求める
        const sweep = async (element, scrollKey, clientKey, sizeKey, action) => {
            for (let position = 0; ;) {
                element[scrollKey] = position;
                await sleep(RENDER_WAIT_MS);
                if (doc.hidden) {
                    throw new Error('取得中にタブが非表示になりました。表示したまま再実行してください');
                }
                if (await action()) {
                    return;
                }
                const end = element[sizeKey] - element[clientKey];
                if (position >= end) {
                    return;
                }
                position = Math.min(end, position + Math.max(1, Math.floor(element[clientKey] * 0.8)));
            }
        };

        // フォーカス中の行は表示領域外でも描画が残るため、描画の有無ではなく位置で判定する
        const isLastRowVisible = () => {
            const { top, bottom } = vertical.getBoundingClientRect();
            return [...vertical.querySelectorAll(`.ag-row[row-index="${last}"]`)].some(row => {
                const rect = row.getBoundingClientRect();
                return row.closest('.ag-root-wrapper') === grid && rect.top < bottom && rect.bottom > top;
            });
        };

        const { scrollTop } = vertical;
        const { scrollLeft } = horizontal;
        try {
            await sweep(vertical, 'scrollTop', 'clientHeight', 'scrollHeight', async () => {
                await sweep(horizontal, 'scrollLeft', 'clientWidth', 'scrollWidth', collect);
                return isLastRowVisible();
            });
        } finally {
            vertical.scrollTop = scrollTop;
            horizontal.scrollLeft = scrollLeft;
        }

        const columns = [...headers].sort(([, a], [, b]) => a.order - b.order);
        if (columns.length === 0) {
            throw new Error('列が見つかりません');
        }
        const names = createUniqueNames(columns.map(([, { name }]) => name));
        const records = [...cells]
            .sort(([a], [b]) => a - b)
            .filter(([index, row]) => row.size > 0 && index >= first && index <= last);
        const rows = records.map(([, row]) => toRecord(names, columns.map(([id]) => row.get(id))));

        // 行番号の抜け、先頭や末尾の未読、読み取れなかったセルや見出しがあれば警告する
        const indexes = new Set([...records.map(([index]) => index), ...fullWidthRows]);
        let complete = start !== null && end !== null;
        for (let index = start; complete && index <= end; index++) {
            complete = indexes.has(index);
        }
        complete = complete && records.every(([, row]) =>
            columns.every(([id]) => row.has(id)) &&
            [...row.keys()].every(id => headers.has(id) || id.startsWith('ag-Grid-')));
        return { rows, note: complete ? ' (画面表示値)' : ' (画面表示値・欠落の可能性あり)' };
    }

    async function readRows(grid, range) {
        const source = findGridApi(grid);
        if (source) {
            try {
                const result = readFromApi(source, range);
                if (result.rows.length > 0) {
                    return result;
                }
            } catch (error) {
                console.warn('[JSONコピー] グリッドAPIでの取得に失敗したため、画面から読み取ります', error);
            }
        }
        return readFromScreen(grid, range);
    }

    // 選択中の行を強調表示する。仮想スクロールで行が差し替わるため、その都度付け直す
    function updateHighlight() {
        highlightRequested = false;
        const targets = new Set();
        if (selection) {
            const [first, last] = getRowRange(selection);
            for (const row of selection.grid.querySelectorAll('.ag-row[row-index]')) {
                const index = getRowIndex(row, selection.grid);
                if (index !== null && index >= first && index <= last) {
                    targets.add(row);
                }
            }
        }
        for (const row of doc.querySelectorAll(`.${SELECTED_CLASS}`)) {
            if (!targets.has(row)) {
                row.classList.remove(SELECTED_CLASS);
            }
        }
        targets.forEach(row => row.classList.add(SELECTED_CLASS));
    }

    function requestHighlight() {
        if (!highlightRequested) {
            highlightRequested = true;
            requestAnimationFrame(updateHighlight);
        }
    }

    // 対象グリッドのデータ行であれば行番号を返す(行展開の内側などはnull)
    function getRowIndex(target, grid) {
        const row = target instanceof unsafeWindow.Element ? target.closest('.ag-row[row-index]') : null;
        if (!row || row.closest('.ag-root-wrapper') !== grid || row.classList.contains('ag-full-width-row')) {
            return null;
        }
        const index = row.getAttribute('row-index');
        return /^\d+$/.test(index) ? Number(index) : null;
    }

    function setSelection(value) {
        selection = value;
        requestHighlight();
        if (toolbar && !busy) {
            toolbar.rangeButton.disabled = !selection;
        }
    }

    function isMultiRow({ anchor, focus }) {
        return anchor !== focus;
    }

    function onMouseDown(event) {
        if (event.button !== 0 || busy) {
            return;
        }
        const grid = findGrid();
        const index = grid ? getRowIndex(event.target, grid) : null;
        if (index === null) {
            return;
        }
        if (event.shiftKey && selection?.grid === grid) {
            // Shift+クリックで文字列が選択されるのを防ぐ
            event.preventDefault();
            setSelection({ ...selection, focus: index });
            return;
        }
        dragging = true;
        setSelection({ grid, anchor: index, focus: index });
    }

    function onMouseMove(event) {
        if (!dragging) {
            return;
        }
        if (!(event.buttons & 1)) {
            dragging = false;
            return;
        }
        const index = selection ? getRowIndex(event.target, selection.grid) : null;
        if (index !== null && index !== selection.focus) {
            setSelection({ ...selection, focus: index });
        }
        if (selection && isMultiRow(selection)) {
            unsafeWindow.getSelection().removeAllRanges();
        }
    }

    function onKeyDown(event) {
        const editing = event.target instanceof unsafeWindow.Element &&
            event.target.closest('input, textarea, [contenteditable="true"], [role="textbox"], .monaco-editor');
        if (!selection || editing) {
            return;
        }
        if (event.key === 'Escape') {
            setSelection(null);
            return;
        }
        // 1行だけの選択中や文字列の選択中は、画面本来のコピー動作を優先する
        const isCopy = (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey &&
            event.key.toLowerCase() === 'c';
        if (isCopy && toolbar && isMultiRow(selection) && unsafeWindow.getSelection().isCollapsed) {
            event.preventDefault();
            event.stopImmediatePropagation();
            copyGrid(toolbar.rangeButton, selection);
        }
    }

    // rangeがnullの場合は全件をコピーする
    async function copyGrid(button, range) {
        if (busy) {
            return;
        }
        busy = true;
        const { allButton, rangeButton } = toolbar;
        const label = range ? RANGE_LABEL : ALL_LABEL;
        allButton.disabled = true;
        rangeButton.disabled = true;
        button.textContent = '取得中...';
        button.title = '';

        try {
            const grid = findGrid();
            if (!grid || (range && range.grid !== grid)) {
                throw new Error('グリッドが見つかりません');
            }
            const { rows, note } = await readRows(grid, range);
            if (rows.length === 0) {
                button.textContent = '対象データなし';
            } else {
                GM_setClipboard(JSON.stringify(rows.map(expandJson), null, 2), 'text');
                button.textContent = `${rows.length}件コピー済み${note}`;
            }
        } catch (error) {
            console.error('[JSONコピー]', error);
            button.textContent = 'コピー失敗';
            button.title = error.message;
        }

        busy = false;
        allButton.disabled = false;
        rangeButton.disabled = !selection;
        const message = button.textContent;
        await sleep(MESSAGE_MS);
        if (!busy && button.textContent === message) {
            button.textContent = label;
            button.title = '';
        }
    }

    function createButton(label, onClick) {
        const button = doc.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.addEventListener('click', onClick);
        return button;
    }

    function createToolbar() {
        const element = doc.createElement('div');
        element.id = TOOLBAR_ID;
        const allButton = createButton(ALL_LABEL, () => copyGrid(allButton, null));
        const rangeButton = createButton(RANGE_LABEL, () => copyGrid(rangeButton, selection));
        rangeButton.disabled = !selection;
        element.append(allButton, rangeButton);
        doc.body.appendChild(element);
        return { element, allButton, rangeButton };
    }

    // グリッドの右上(検索アイコンの左側)にボタンを追従させる
    function updateToolbar() {
        const grid = findGrid();
        if (selection && selection.grid !== grid) {
            setSelection(null);
        }
        if (!grid) {
            if (toolbar) {
                toolbar.element.style.display = 'none';
            }
            return;
        }
        if (!toolbar?.element.isConnected) {
            toolbar = createToolbar();
        }
        const rect = grid.getBoundingClientRect();
        const { style } = toolbar.element;
        style.display = '';
        style.top = `${Math.max(0, rect.top - 34)}px`;
        style.right = `${Math.max(0, doc.documentElement.clientWidth - rect.right + 90)}px`;
        if (selection) {
            requestHighlight();
        }
    }

    GM_addStyle(`
        #${TOOLBAR_ID} {
            position: fixed;
            z-index: 1000;
            display: flex;
            gap: 6px;
        }
        #${TOOLBAR_ID} button {
            height: 26px;
            padding: 0 10px;
            background-color: #0f6cbd;
            color: #ffffff;
            border: none;
            border-radius: 4px;
            font-size: 12px;
            white-space: nowrap;
            cursor: pointer;
        }
        #${TOOLBAR_ID} button:disabled {
            opacity: 0.5;
            cursor: default;
        }
        .${SELECTED_CLASS} {
            background-color: rgba(15, 108, 189, 0.25) !important;
        }
    `);

    doc.addEventListener('mousedown', onMouseDown, true);
    doc.addEventListener('mousemove', onMouseMove, true);
    doc.addEventListener('mouseup', () => { dragging = false; }, true);
    doc.addEventListener('keydown', onKeyDown, true);
    doc.addEventListener('scroll', () => selection && requestHighlight(), true);

    setInterval(updateToolbar, POSITION_INTERVAL_MS);
    updateToolbar();
})();
