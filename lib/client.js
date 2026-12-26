"use strict";
/**
 * @wangdd/dsh-optimize-input — Client half for DSH rc.5 Web/Desktop GUI.
 *
 * Optimizes the text currently typed in the composer (a message draft), not a prompt or
 * session setting.
 *
 * Registers:
 *   - conversation.input.left    : compact 「优化输入」 button inside the composer tool row
 *   - conversation.input.overlay : modal panel (portalled to document.body) with preview / history
 *
 * Clicking the button starts a one-click background optimization: no modal, no backdrop,
 * no extra step. The user can keep typing, send messages or switch away; a non-blocking
 * toast reports progress, completion and failure. Writing a rewritten version back goes
 * through inputActions.setDraft only after the Host has snapshotted the previous draft;
 * 「撤销写回」 restores it. The plugin never changes session or agent settings.
 */
(() => {
    const g = globalThis;
    const win = g.window ?? g;
    const loader = win.__ModuleLoader__;
    if (!loader || typeof loader.load !== 'function')
        return;
    loader.load({
        id: '@wangdd/dsh-optimize-input',
        factory: (require) => {
            const React = require('react');
            const ReactDOM = require('react-dom');
            const h = React.createElement;
            const { useState, useEffect, useRef } = React;
            const PLUGIN_ID = '@wangdd/dsh-optimize-input';
            const STRATEGIES = [
                { id: 'enhance', label: '增强补全', hint: '把一句话写成完整需求：目标、范围、约束、输出要求与验收标准（默认）' },
                { id: 'polish', label: '自然润色', hint: '只修错别字、标点和语病，保留你的原话和语气' },
                { id: 'structured', label: '分点梳理', hint: '多件事按逻辑分段分点，只重组原文，不扩写' },
                { id: 'concise', label: '精简', hint: '去掉口头禅、重复和铺垫，事实、要求与分寸不丢' },
                { id: 'formal', label: '正式表达', hint: '改成得体的书面语，适合工作沟通；不添原文没有的承诺或客套' },
                { id: 'ab', label: '两版对照', hint: '同时给出增强版和精简版，二选一写入' },
            ];
            const LEGACY_LABELS = {
                structure: '旧版·结构提示词', roleplay: '旧版·角色强化', critique: '旧版·只评测',
            };
            const strategyLabel = (id) => STRATEGIES.find(s => s.id === id)?.label ?? LEGACY_LABELS[id] ?? id;
            const knownStrategy = (id) => STRATEGIES.some(s => s.id === id) ? id : 'enhance';
            // -------------------------------------------------------------------
            // Shared client store (module instance lives for the Client plugin run)
            // -------------------------------------------------------------------
            const listeners = new Set();
            let state = {
                open: false,
                sessionId: '',
                originalDraft: '',
                sourceText: '',
                parentId: null,
                strategy: 'enhance',
                tab: 'result',
                phase: 'idle', // idle | loading | done | error
                entry: null,
                selectedCandidateId: null,
                diff: '',
                diffStats: null,
                diffLoading: false,
                error: '',
                notice: null, // { kind: 'info' | 'success' | 'error', text }
                busy: '',
                history: [],
                draftUndoCount: 0,
                quickJobs: {}, // sessionId -> { status, controller, startedDraft, entry, error, applied, at }
                toast: null,
            };
            let lastStrategy = 'enhance';
            let activeAbort = null;
            let diffTicket = 0;
            let toastTimer = null;
            let toastSeq = 0;
            function emit() {
                for (const listener of [...listeners]) {
                    try {
                        listener();
                    }
                    catch { /* one bad listener must not break the panel */ }
                }
            }
            function setState(patch) {
                state = { ...state, ...patch };
                emit();
            }
            function showToast(toast, ttlMs = 0) {
                if (toastTimer !== null) {
                    win.clearTimeout?.(toastTimer);
                    toastTimer = null;
                }
                const id = ++toastSeq;
                setState({ toast: { ...toast, id } });
                renderToastDom(state.toast);
                if (ttlMs > 0) {
                    toastTimer = win.setTimeout(() => {
                        if (state.toast?.id === id)
                            setState({ toast: null });
                        renderToastDom(state.toast);
                        toastTimer = null;
                    }, ttlMs);
                }
            }
            function hideToast(id) {
                if (toastTimer !== null) {
                    win.clearTimeout?.(toastTimer);
                    toastTimer = null;
                }
                if (id === undefined || state.toast?.id === id)
                    setState({ toast: null });
                renderToastDom(state.toast);
            }
            /**
             * Non-blocking status / completion / failure toast rendered straight into
             * document.body (outside the session-scoped React slot), so it survives typing,
             * switching sessions and closing the details panel.
             */
            function renderToastDom(toast) {
                if (typeof document === 'undefined' || typeof document.createElement !== 'function')
                    return;
                let root;
                try {
                    root = document.getElementById('dpo-toast-root');
                }
                catch {
                    return;
                }
                if (!toast) {
                    if (root && typeof root.remove === 'function')
                        root.remove();
                    return;
                }
                if (!root) {
                    root = document.createElement('div');
                    root.id = 'dpo-toast-root';
                    document.body?.appendChild?.(root);
                }
                if (typeof root.replaceChildren === 'function')
                    root.replaceChildren();
                else
                    while (root.firstChild)
                        root.removeChild(root.firstChild);
                const box = document.createElement('div');
                box.className = `dpo-toast dpo-toast-${toast.kind}`;
                box.setAttribute?.('role', toast.kind === 'error' ? 'alert' : 'status');
                box.setAttribute?.('data-dsh-po-toast', toast.kind);
                const indicator = document.createElement('span');
                indicator.className = toast.kind === 'loading' ? 'dpo-spinner dpo-spinner-sm' : 'dpo-toast-dot';
                box.appendChild?.(indicator);
                const text = document.createElement('span');
                text.className = 'dpo-toast-text';
                text.textContent = String(toast.text ?? '');
                box.appendChild?.(text);
                const addBtn = (label, primary, handler, attr) => {
                    if (!label)
                        return;
                    const btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = primary ? 'dpo-toast-btn dpo-toast-btn-primary' : 'dpo-toast-btn';
                    btn.setAttribute?.(attr, '');
                    btn.textContent = label;
                    btn.addEventListener?.('click', () => {
                        try {
                            handler();
                        }
                        catch { /* ignore handler error */ }
                    });
                    box.appendChild?.(btn);
                };
                addBtn(toast.actionLabel ?? '', true, () => toast.action?.(), 'data-dsh-po-toast-action');
                addBtn(toast.secondaryLabel ?? '', false, () => toast.secondary?.(), 'data-dsh-po-toast-secondary');
                addBtn('✕', false, () => { hideToast(toast.id); }, 'data-dsh-po-toast-close');
                root.appendChild?.(box);
            }
            function setQuickJob(sessionId, patch) {
                const jobs = { ...(state.quickJobs ?? {}) };
                if (patch === null)
                    delete jobs[sessionId];
                else
                    jobs[sessionId] = { ...(jobs[sessionId] ?? {}), ...patch };
                setState({ quickJobs: jobs });
            }
            // Mirrored from the composer slot's render so async completion can compare
            // drafts without calling a React selector hook outside render.
            const latestDrafts = {};
            let activeSessionId = '';
            function useOptState() {
                const [, force] = useState(0);
                useEffect(() => {
                    const listener = () => force((value) => value + 1);
                    listeners.add(listener);
                    return () => { listeners.delete(listener); };
                }, []);
                return state;
            }
            const apiBase = () => {
                const raw = String(document.baseURI || win.location?.href || 'http://127.0.0.1/');
                return raw.endsWith('/') ? raw : `${raw}/`;
            };
            async function api(action, payload, signal) {
                let response;
                try {
                    response = await win.fetch(new URL('optimize-input/api', apiBase()).href, {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        credentials: 'same-origin',
                        body: JSON.stringify(payload),
                        signal,
                    });
                }
                catch (error) {
                    if (error && error.name === 'AbortError')
                        throw error;
                    throw new Error('无法连接宿主插件接口，请确认 @wangdd/dsh-optimize-input 已在当前 profile 启用。');
                }
                let parsed = null;
                try {
                    parsed = await response.json();
                }
                catch { /* non-JSON gateway response */ }
                if (!response.ok || parsed === null || parsed.ok !== true) {
                    if (response.status === 401 || response.status === 403) {
                        throw new Error('当前页面没有访问优化器接口的权限（需要已认证的 DSH 会话）。');
                    }
                    throw new Error(parsed?.error?.message || `优化器接口返回 HTTP ${response.status}`);
                }
                return parsed.value;
            }
            function chosenCandidate() {
                const entry = state.entry;
                if (!entry || !Array.isArray(entry.candidates) || entry.candidates.length === 0)
                    return null;
                return entry.candidates.find((c) => c.id === state.selectedCandidateId)
                    ?? entry.candidates.find((c) => c.id === entry.recommendedId)
                    ?? entry.candidates[0];
            }
            function formatTime(ms) {
                try {
                    return new Date(ms).toLocaleString('zh-CN', { hour12: false });
                }
                catch {
                    return String(ms);
                }
            }
            async function refreshSnapshot(sessionId) {
                try {
                    const value = await api('history', { action: 'history', sessionId });
                    if (state.sessionId !== sessionId || !state.open)
                        return;
                    setState({
                        history: value.entries ?? [],
                        draftUndoCount: Number(value.draftUndoCount ?? 0),
                    });
                }
                catch (error) {
                    if (state.sessionId === sessionId) {
                        setState({ notice: { kind: 'error', text: `读取历史失败：${error?.message ?? String(error)}` } });
                    }
                }
            }
            async function loadDiff(sessionId, entryId, candidateId) {
                const ticket = ++diffTicket;
                setState({ diffLoading: true });
                try {
                    const value = await api('diff', { action: 'diff', sessionId, entryId, candidateId });
                    if (ticket !== diffTicket || !state.open || state.sessionId !== sessionId)
                        return;
                    if (state.entry?.id !== entryId || state.selectedCandidateId !== candidateId)
                        return;
                    setState({ diff: value.diff ?? '', diffStats: value.stats ?? null, diffLoading: false });
                }
                catch (error) {
                    if (ticket !== diffTicket)
                        return;
                    setState({ diffLoading: false, diff: '', diffStats: null, notice: { kind: 'error', text: `加载 diff 失败：${error?.message ?? String(error)}` } });
                }
            }
            function startOptimize(options) {
                const sessionId = state.sessionId;
                if (!sessionId)
                    return;
                const input = String(options.input ?? '');
                if (input.trim() === '') {
                    setState({ notice: { kind: 'info', text: '请先输入要优化的文字。原草稿不会被改动。' } });
                    return;
                }
                if (activeAbort)
                    activeAbort.abort();
                const run = new AbortController();
                activeAbort = run;
                diffTicket++;
                lastStrategy = options.strategy;
                setState({
                    phase: 'loading',
                    strategy: options.strategy,
                    sourceText: input,
                    parentId: options.parentId ?? null,
                    tab: 'result',
                    entry: null,
                    selectedCandidateId: null,
                    diff: '',
                    diffStats: null,
                    diffLoading: false,
                    error: '',
                    notice: null,
                    busy: '',
                });
                api('optimize', {
                    action: 'optimize', sessionId, input, strategy: options.strategy,
                    ...(options.parentId ? { parentId: options.parentId } : {}),
                }, run.signal).then((value) => {
                    if (run.signal.aborted || state.sessionId !== sessionId)
                        return;
                    if (activeAbort === run)
                        activeAbort = null;
                    const entry = value.entry;
                    const recommended = entry.recommendedId ?? entry.candidates?.[0]?.id ?? null;
                    setState({
                        phase: 'done',
                        entry,
                        selectedCandidateId: recommended,
                        notice: typeof entry?.warning === 'string' && entry.warning !== ''
                            ? { kind: 'info', text: entry.warning }
                            : null,
                    });
                    if (recommended)
                        void loadDiff(sessionId, entry.id, recommended);
                    else
                        setState({ diff: '', diffStats: null, diffLoading: false });
                    void refreshSnapshot(sessionId);
                }).catch((error) => {
                    const aborted = run.signal.aborted;
                    if (activeAbort === run)
                        activeAbort = null;
                    if (state.sessionId !== sessionId)
                        return;
                    if (aborted) {
                        // Superseded by a newer run: that run owns the loading state.
                        if (state.phase === 'loading' && activeAbort !== run && activeAbort !== null)
                            return;
                        if (state.open)
                            setState({ phase: 'idle', notice: { kind: 'info', text: '已取消本次优化。原文与输入框草稿保持不变。' } });
                        return;
                    }
                    setState({ phase: 'error', error: error?.message ?? String(error), notice: null });
                });
            }
            function openForSession(sessionId, draft) {
                if (!sessionId)
                    return;
                if (state.open && state.sessionId === sessionId)
                    return;
                if (activeAbort)
                    activeAbort.abort();
                activeAbort = null;
                diffTicket++;
                const text = typeof draft === 'string' ? draft : '';
                setState({
                    open: true,
                    sessionId,
                    originalDraft: text,
                    sourceText: text,
                    parentId: null,
                    strategy: lastStrategy,
                    tab: 'result',
                    phase: 'idle',
                    entry: null,
                    selectedCandidateId: null,
                    diff: '',
                    diffStats: null,
                    diffLoading: false,
                    error: '',
                    notice: text.trim() === ''
                        ? { kind: 'info', text: '输入框当前为空：请在上方写下要优化的文字，再点「开始优化」。原文不会被自动改掉。' }
                        : null,
                    busy: '',
                    history: [],
                    draftUndoCount: 0,
                });
                void refreshSnapshot(sessionId);
                if (text.trim() !== '')
                    startOptimize({ input: text, strategy: lastStrategy, parentId: null });
            }
            function closePanel() {
                if (activeAbort)
                    activeAbort.abort();
                activeAbort = null;
                diffTicket++;
                if (state.open)
                    setState({ open: false, phase: state.phase === 'loading' ? 'idle' : state.phase, busy: '' });
            }
            function chooseStrategy(id) {
                if (state.phase === 'loading')
                    return;
                lastStrategy = id;
                if (state.sourceText.trim() === '') {
                    setState({ strategy: id, notice: { kind: 'info', text: '请先输入要优化的文字，再选择优化方式开始。' } });
                    return;
                }
                startOptimize({ input: state.sourceText, strategy: id, parentId: null });
            }
            function selectCandidate(id) {
                if (!state.entry || state.selectedCandidateId === id)
                    return;
                setState({ selectedCandidateId: id, diff: '', diffStats: null });
                void loadDiff(state.sessionId, state.entry.id, id);
            }
            function openHistoryEntry(entry) {
                diffTicket++;
                const selected = entry.recommendedId ?? entry.candidates?.[0]?.id ?? null;
                setState({
                    entry,
                    phase: 'done',
                    strategy: knownStrategy(entry.strategy),
                    sourceText: entry.original,
                    parentId: entry.parentId ?? null,
                    selectedCandidateId: selected,
                    diff: '',
                    diffStats: null,
                    diffLoading: false,
                    error: '',
                    notice: null,
                    tab: 'result',
                });
                if (selected)
                    void loadDiff(state.sessionId, entry.id, selected);
            }
            async function copyText(text) {
                try {
                    if (win.navigator?.clipboard?.writeText) {
                        await win.navigator.clipboard.writeText(text);
                        return;
                    }
                    throw new Error('clipboard unavailable');
                }
                catch {
                    const area = document.createElement('textarea');
                    area.value = text;
                    area.setAttribute('readonly', '');
                    area.style.position = 'fixed';
                    area.style.left = '-9999px';
                    area.style.opacity = '0';
                    document.body.appendChild(area);
                    area.select();
                    const ok = document.execCommand('copy');
                    area.remove();
                    if (!ok)
                        throw new Error('浏览器拒绝了剪贴板写入');
                }
            }
            async function handleCopy() {
                const candidate = chosenCandidate();
                if (!candidate)
                    return;
                setState({ busy: 'copy', notice: null });
                try {
                    await copyText(candidate.text);
                    setState({ busy: '', notice: { kind: 'success', text: `已复制改写 ${candidate.id} 到剪贴板；输入框未改动。` } });
                }
                catch (error) {
                    setState({ busy: '', notice: { kind: 'error', text: `复制失败：${error?.message ?? String(error)}` } });
                }
            }
            async function handleWriteDraft(props, currentDraft) {
                const candidate = chosenCandidate();
                if (!candidate)
                    return;
                if (!props.inputActions || typeof props.inputActions.setDraft !== 'function') {
                    setState({ notice: { kind: 'error', text: '当前输入框不支持写入草稿；可改用「复制结果」。' } });
                    return;
                }
                const before = typeof currentDraft === 'string' ? currentDraft : '';
                if (before === candidate.text) {
                    setState({ notice: { kind: 'info', text: '输入框里已经是这段改写结果，无需重复写入。' } });
                    return;
                }
                setState({ busy: 'write', notice: null });
                try {
                    const value = await api('record-draft', {
                        action: 'record-draft', sessionId: state.sessionId, before, after: candidate.text,
                        entryId: state.entry?.id ?? null,
                    });
                    props.inputActions.setDraft(candidate.text);
                    setState({
                        busy: '',
                        draftUndoCount: Number(value.draftUndoCount ?? 0),
                        notice: { kind: 'success', text: '已把改写结果写入输入框；写入前的草稿已快照保存。点上方「撤销写回」可恢复原文。' },
                    });
                }
                catch (error) {
                    setState({ busy: '', notice: { kind: 'error', text: `写入输入框失败，草稿未改动：${error?.message ?? String(error)}` } });
                }
            }
            async function handleUndoDraft(props, currentDraft) {
                if (!props.inputActions || typeof props.inputActions.setDraft !== 'function')
                    return;
                setState({ busy: 'undo-draft', notice: null });
                try {
                    const peek = await api('peek-draft', { action: 'peek-draft', sessionId: state.sessionId });
                    const undo = peek.undo;
                    if (!undo) {
                        setState({ busy: '', draftUndoCount: 0, notice: { kind: 'info', text: '没有可撤销的写回记录。' } });
                        return;
                    }
                    const current = typeof currentDraft === 'string' ? currentDraft : '';
                    if (current !== undo.after && current !== undo.before) {
                        const proceed = typeof win.confirm === 'function'
                            ? win.confirm('输入框在上次写回后又有改动。\n撤销将用写回前的原文覆盖当前输入框内容，是否继续？')
                            : false;
                        if (!proceed) {
                            setState({ busy: '', notice: { kind: 'info', text: '已取消撤销，当前输入保持不变。' } });
                            return;
                        }
                    }
                    const value = await api('undo-draft', { action: 'undo-draft', sessionId: state.sessionId, expectedAt: undo.at });
                    if (!value.undo) {
                        setState({ busy: '', draftUndoCount: Number(value.draftUndoCount ?? 0), notice: { kind: 'info', text: '没有可撤销的写回记录。' } });
                        return;
                    }
                    props.inputActions.setDraft(value.undo.before);
                    setState({
                        busy: '',
                        draftUndoCount: Number(value.draftUndoCount ?? 0),
                        notice: { kind: 'success', text: '已撤销写回：输入框已恢复为写回前的原文。' },
                    });
                }
                catch (error) {
                    setState({ busy: '', notice: { kind: 'error', text: `撤销写回失败：${error?.message ?? String(error)}` } });
                }
            }
            // -------------------------------------------------------------------
            // One-click background optimization (composer button)
            // -------------------------------------------------------------------
            function cancelQuick(sessionId) {
                const job = state.quickJobs?.[sessionId];
                if (job?.status !== 'running')
                    return;
                try {
                    job.controller?.abort();
                }
                catch { /* already aborted */ }
                setQuickJob(sessionId, null);
                showToast({ kind: 'info', text: '已取消本次优化，输入框草稿未改动。' }, 4000);
            }
            async function applyQuickResult(props, sessionId, entry) {
                if (String(props?.sessionId ?? '') !== sessionId) {
                    showToast({ kind: 'info', text: '当前已不在该会话，不能写回草稿；可点「查看详情」复制结果。' }, 7000);
                    return;
                }
                if (!props?.inputActions || typeof props.inputActions.setDraft !== 'function') {
                    showToast({ kind: 'error', text: '当前输入框不支持写入草稿，可点「查看详情」复制结果。' }, 8000);
                    return;
                }
                const candidate = entry?.candidates?.[0];
                if (!candidate)
                    return;
                const before = latestDrafts[sessionId] ?? String(entry?.original ?? '');
                if (before === candidate.text) {
                    showToast({ kind: 'info', text: '输入框里已经是这段改写结果。' }, 4000);
                    return;
                }
                try {
                    const value = await api('record-draft', {
                        action: 'record-draft', sessionId, before, after: candidate.text, entryId: entry.id,
                    });
                    props.inputActions.setDraft(candidate.text);
                    setQuickJob(sessionId, { applied: true });
                    showToast({
                        kind: 'success',
                        text: '已优化并写入输入框 · 可随时恢复原文',
                        actionLabel: '撤销写回',
                        action: () => { void undoQuickWrite(props, sessionId); },
                        secondaryLabel: '查看详情',
                        secondary: () => { showDetails(sessionId, entry); },
                    }, 15000);
                }
                catch (error) {
                    showToast({
                        kind: 'error',
                        text: `写入输入框失败，草稿未改动：${error?.message ?? String(error)}`,
                        actionLabel: '查看详情',
                        action: () => { showDetails(sessionId, entry); },
                    }, 10000);
                }
            }
            async function undoQuickWrite(props, sessionId) {
                if (String(props?.sessionId ?? '') !== sessionId)
                    return;
                if (!props?.inputActions || typeof props.inputActions.setDraft !== 'function')
                    return;
                try {
                    const peek = await api('peek-draft', { action: 'peek-draft', sessionId });
                    const undo = peek.undo;
                    if (!undo) {
                        showToast({ kind: 'info', text: '没有可撤销的写回记录。' }, 4000);
                        return;
                    }
                    const current = latestDrafts[sessionId] ?? '';
                    if (current !== undo.after && current !== undo.before) {
                        const proceed = typeof win.confirm === 'function'
                            ? win.confirm('输入框在上次写回后又有改动。\n撤销将用写回前的原文覆盖当前输入框内容，是否继续？')
                            : false;
                        if (!proceed) {
                            showToast({ kind: 'info', text: '已取消撤销，当前输入保持不变。' }, 4000);
                            return;
                        }
                    }
                    const value = await api('undo-draft', { action: 'undo-draft', sessionId, expectedAt: undo.at });
                    if (!value.undo) {
                        showToast({ kind: 'info', text: '没有可撤销的写回记录。' }, 4000);
                        return;
                    }
                    props.inputActions.setDraft(value.undo.before);
                    setQuickJob(sessionId, { applied: false });
                    showToast({ kind: 'success', text: '已撤销写回，输入框恢复为优化前的原文。' }, 6000);
                }
                catch (error) {
                    showToast({ kind: 'error', text: `撤销写回失败：${error?.message ?? String(error)}` }, 8000);
                }
            }
            function showDetails(sessionId, entry) {
                if (!sessionId)
                    return;
                if (activeSessionId !== '' && activeSessionId !== sessionId) {
                    const text = String(entry?.candidates?.[0]?.text ?? '');
                    if (text !== '') {
                        void copyText(text).then(() => {
                            showToast({ kind: 'success', text: '已复制改写结果。该记录属于另一个会话，未改动当前输入框。' }, 7000);
                        }).catch(() => {
                            showToast({ kind: 'info', text: '该优化属于另一个会话；回到原会话后再点「查看详情」。' }, 7000);
                        });
                    }
                    return;
                }
                if (activeAbort)
                    activeAbort.abort();
                activeAbort = null;
                diffTicket++;
                const selected = entry?.recommendedId ?? entry?.candidates?.[0]?.id ?? null;
                setState({
                    open: true,
                    sessionId,
                    originalDraft: entry?.original ?? '',
                    sourceText: entry?.original ?? '',
                    parentId: entry?.parentId ?? null,
                    strategy: knownStrategy(entry?.strategy ?? 'enhance'),
                    tab: 'result',
                    phase: 'done',
                    entry,
                    selectedCandidateId: selected,
                    diff: '',
                    diffStats: null,
                    diffLoading: false,
                    error: '',
                    notice: null,
                    busy: '',
                    history: [],
                    draftUndoCount: 0,
                });
                hideToast();
                void refreshSnapshot(sessionId);
                if (selected)
                    void loadDiff(sessionId, entry.id, selected);
            }
            function triggerQuickOptimize(props, draft) {
                const sessionId = String(props?.sessionId ?? '');
                if (!sessionId)
                    return;
                const job = state.quickJobs?.[sessionId];
                if (job?.status === 'running') {
                    cancelQuick(sessionId);
                    return;
                }
                const input = typeof draft === 'string' ? draft : '';
                if (input.trim() === '') {
                    showToast({ kind: 'info', text: '输入框为空，写点内容后再点「优化输入」。' }, 5000);
                    return;
                }
                const controller = new AbortController();
                setQuickJob(sessionId, { status: 'running', controller, startedDraft: input, entry: null, error: '', applied: false, at: Date.now() });
                api('quick-optimize', { action: 'quick-optimize', sessionId, input }, controller.signal).then((value) => {
                    const current = state.quickJobs?.[sessionId];
                    if (!current || current.status !== 'running' || current.controller !== controller)
                        return;
                    const entry = value.entry;
                    const sameSession = String(props?.sessionId ?? '') === sessionId;
                    const changedWhileRunning = (latestDrafts[sessionId] ?? input) !== input;
                    setQuickJob(sessionId, { status: 'done', controller: null, entry, error: '', at: Date.now() });
                    if (sameSession && !changedWhileRunning) {
                        void applyQuickResult(props, sessionId, entry);
                    }
                    else {
                        showToast({
                            kind: 'success',
                            text: changedWhileRunning
                                ? '优化完成。你在优化期间改过输入框，未自动覆盖；点「应用结果」写回。'
                                : '优化完成。当前已不在原会话，可点「查看详情」复制结果。',
                            actionLabel: sameSession ? '应用结果' : '查看详情',
                            action: () => {
                                if (sameSession)
                                    void applyQuickResult(props, sessionId, entry);
                                else
                                    showDetails(sessionId, entry);
                            },
                            secondaryLabel: sameSession ? '查看详情' : undefined,
                            secondary: sameSession ? () => { showDetails(sessionId, entry); } : undefined,
                        }, 20000);
                    }
                }).catch((error) => {
                    const current = state.quickJobs?.[sessionId];
                    if (!current || current.status !== 'running' || current.controller !== controller)
                        return;
                    if (controller.signal.aborted)
                        return;
                    const message = error?.message ?? String(error);
                    setQuickJob(sessionId, { status: 'error', controller: null, error: message, at: Date.now() });
                    showToast({
                        kind: 'error',
                        text: `优化失败：${message}。原草稿未改动。`,
                        actionLabel: '重试',
                        action: () => { triggerQuickOptimize(props, latestDrafts[sessionId] ?? input); },
                        secondaryLabel: '关闭',
                        secondary: () => { hideToast(); },
                    }, 20000);
                });
            }
            function handleIterate() {
                const candidate = chosenCandidate();
                if (!candidate || !state.entry)
                    return;
                startOptimize({ input: candidate.text, strategy: knownStrategy(state.strategy), parentId: state.entry.id });
            }
            function switchTab(tab) {
                setState({ tab });
                if (tab === 'history')
                    void refreshSnapshot(state.sessionId);
            }
            // -------------------------------------------------------------------
            // Presentational pieces
            // -------------------------------------------------------------------
            function OptimizeIcon(props) {
                const size = props?.size ?? 15;
                return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true', style: { flex: '0 0 auto' } }, h('path', { d: 'M5 4h9M5 9h7M5 14h5', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }), h('path', { d: 'M17.5 3.5l1.3 3.2 3.2 1.3-3.2 1.3-1.3 3.2-1.3-3.2L13 8l3.2-1.3z', fill: 'currentColor', opacity: 0.9 }), h('path', { d: 'M16.5 14l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z', fill: 'currentColor', opacity: 0.65 }));
            }
            function ScoreMeter(props) {
                const value = Number(props.value) || 0;
                const filled = Math.max(0, Math.min(5, Math.round(value)));
                return h('span', { className: 'dpo-meter', 'aria-hidden': 'true' }, [0, 1, 2, 3, 4].map(i => h('span', { key: i, className: `dpo-meter-dot${i < filled ? ' dpo-meter-on' : ''}` })));
            }
            function DiffBlock(props) {
                const { text, loading, stats } = props;
                if (loading)
                    return h('div', { className: 'dpo-diff dpo-diff-empty' }, h('span', { className: 'dpo-spinner dpo-spinner-sm' }), '正在计算 diff…');
                const lines = String(text ?? '').split('\n');
                return h('div', null, stats ? h('div', { className: 'dpo-diff-stats' }, h('span', { className: 'dpo-stat-add' }, `+${stats.additions}`), h('span', { className: 'dpo-stat-del' }, `−${stats.deletions}`), h('span', { className: 'dpo-stat-ctx' }, `${stats.unchanged} 行未变`)) : null, h('pre', { className: 'dpo-diff', 'data-dsh-po-diff': '', tabIndex: 0 }, lines.map((line, index) => {
                    let cls = 'dpo-diff-line';
                    if (index < 2 && (line.startsWith('--- ') || line.startsWith('+++ ')))
                        cls += ' dpo-diff-file';
                    else if (line.startsWith('@@'))
                        cls += ' dpo-diff-hunk';
                    else if (line.startsWith('+'))
                        cls += ' dpo-diff-add';
                    else if (line.startsWith('-'))
                        cls += ' dpo-diff-del';
                    else if (line.startsWith('（无差异）'))
                        cls += ' dpo-diff-same';
                    return h('span', { key: index, className: cls }, `${line}\n`);
                })));
            }
            // -------------------------------------------------------------------
            // Composer button
            // -------------------------------------------------------------------
            function OptimizeButton(props) {
                const st = useOptState();
                const draft = typeof props.useInput === 'function' ? (props.useInput((s) => s?.draft) ?? '') : '';
                const sid = String(props.sessionId ?? '');
                latestDrafts[sid] = draft;
                if (sid !== '')
                    activeSessionId = sid;
                const active = Boolean(st.open && st.sessionId === props.sessionId);
                const job = st.quickJobs?.[sid];
                const running = job?.status === 'running';
                return h('button', {
                    type: 'button',
                    className: `dpo-trigger${active ? ' dpo-trigger-active' : ''}${running ? ' dpo-trigger-running' : ''}`,
                    'data-dsh-po-button': '',
                    'data-dsh-po-trigger-state': running ? 'running' : active ? 'open' : 'closed',
                    'aria-label': '优化输入',
                    'aria-pressed': active ? 'true' : 'false',
                    title: running
                        ? '正在后台优化输入框文字；可继续输入或离开，再点一次取消'
                        : '一键优化输入框文字（后台执行、完成自动写回并可撤销）；Alt/Shift + 点击打开详细面板',
                    disabled: !props.sessionId,
                    onClick: (event) => {
                        if (event && (event.altKey || event.shiftKey)) {
                            openForSession(sid, draft);
                        }
                        else {
                            triggerQuickOptimize(props, draft);
                        }
                    },
                }, running ? h('span', { className: 'dpo-spinner dpo-spinner-sm' }) : h(OptimizeIcon, { size: 15 }), h('span', { className: 'dpo-trigger-label' }, running ? '优化中…' : '优化输入'));
            }
            // -------------------------------------------------------------------
            // Modal panel (registered in conversation.input.overlay, portalled to body)
            // -------------------------------------------------------------------
            function OptimizerOverlay(props) {
                const st = useOptState();
                const currentDraft = typeof props.useInput === 'function' ? (props.useInput((s) => s?.draft) ?? '') : '';
                const textareaRef = useRef(null);
                const openHere = Boolean(st.open && st.sessionId === props.sessionId);
                useEffect(() => {
                    if (!openHere)
                        return undefined;
                    const onKey = (event) => {
                        if (event.key !== 'Escape')
                            return;
                        const target = event.target;
                        closePanel();
                        if (target && typeof target.blur === 'function')
                            target.blur();
                    };
                    win.addEventListener('keydown', onKey);
                    return () => win.removeEventListener('keydown', onKey);
                }, [openHere]);
                useEffect(() => {
                    if (!openHere)
                        return undefined;
                    if (st.phase !== 'loading' && textareaRef.current && typeof textareaRef.current.focus === 'function') {
                        try {
                            textareaRef.current.focus({ preventScroll: true });
                        }
                        catch { /* focus is best effort */ }
                    }
                    return undefined;
                }, [st.open, st.sessionId, st.phase === 'loading']);
                if (!openHere)
                    return null;
                const entry = st.entry;
                const candidate = chosenCandidate();
                const isLoading = st.phase === 'loading';
                const isBusy = st.busy !== '';
                const stale = Boolean(entry && st.sourceText.trim() !== entry.original.trim());
                const historyNewestFirst = [...(st.history ?? [])].reverse();
                const header = h('div', { className: 'dpo-header' }, h('div', { className: 'dpo-title-wrap' }, h('span', { className: 'dpo-logo' }, h(OptimizeIcon, { size: 18 })), h('div', null, h('div', { className: 'dpo-title' }, '优化输入'), h('div', { className: 'dpo-subtitle' }, '改写你输入框里的这段话，只预览、不自动替换；写入后仍可撤销'))), h('div', { className: 'dpo-header-actions' }, st.draftUndoCount > 0 ? h('button', {
                    type: 'button', className: 'dpo-btn dpo-btn-undo', 'data-dsh-po-action': 'undo-draft',
                    disabled: isBusy, title: '把输入框恢复为上一次写回之前的原文；可连续撤销',
                    onClick: () => { void handleUndoDraft(props, currentDraft); },
                }, st.busy === 'undo-draft' ? '撤销中…' : `↩ 撤销写回（${st.draftUndoCount}）`) : null, h('button', {
                    type: 'button', className: 'dpo-icon-btn', 'data-dsh-po-action': 'close', 'aria-label': '关闭优化输入面板', title: '关闭（Esc）——草稿保持不变',
                    onClick: closePanel,
                }, '✕')));
                const sourceSection = h('div', { className: 'dpo-source' }, h('div', { className: 'dpo-label-row' }, h('label', { className: 'dpo-label', htmlFor: 'dpo-source-input' }, '要优化的文字'), h('span', { className: 'dpo-label-hint' }, '这里是你输入框里的原话；优化不会自动清空或替换输入框')), h('textarea', {
                    id: 'dpo-source-input', ref: textareaRef, className: 'dpo-textarea', 'data-dsh-po-source': '',
                    value: st.sourceText, rows: Math.min(7, Math.max(3, String(st.sourceText).split('\n').length + 1)),
                    spellCheck: false, disabled: isLoading,
                    placeholder: '在这里输入或粘贴你想优化的话，例如：帮我写个贪吃蛇',
                    onChange: (event) => setState({ sourceText: event.target.value, parentId: null }),
                }), h('div', { className: 'dpo-strategy-row', role: 'group', 'aria-label': '优化方式' }, h('span', { className: 'dpo-label dpo-strategy-label' }, '方式'), STRATEGIES.map(item => h('button', {
                    key: item.id, type: 'button', title: item.hint,
                    className: `dpo-chip${st.strategy === item.id ? ' dpo-chip-active' : ''}`,
                    'data-dsh-po-strategy': item.id, 'aria-pressed': st.strategy === item.id ? 'true' : 'false', disabled: isLoading,
                    onClick: () => chooseStrategy(item.id),
                }, item.label)), h('button', {
                    type: 'button', className: 'dpo-btn dpo-btn-primary dpo-go', 'data-dsh-po-action': 'optimize',
                    disabled: isLoading || String(st.sourceText).trim() === '',
                    onClick: () => startOptimize({ input: st.sourceText, strategy: st.strategy, parentId: null }),
                }, isLoading ? '优化中…' : (entry ? '重新优化' : '开始优化'))));
                const tabs = h('div', { className: 'dpo-tabs', role: 'tablist' }, h('button', {
                    type: 'button', role: 'tab', 'aria-selected': st.tab === 'result' ? 'true' : 'false',
                    className: `dpo-tab${st.tab === 'result' ? ' dpo-tab-active' : ''}`, 'data-dsh-po-tab': 'result',
                    onClick: () => switchTab('result'),
                }, '结果预览'), h('button', {
                    type: 'button', role: 'tab', 'aria-selected': st.tab === 'history' ? 'true' : 'false',
                    className: `dpo-tab${st.tab === 'history' ? ' dpo-tab-active' : ''}`, 'data-dsh-po-tab': 'history',
                    onClick: () => switchTab('history'),
                }, `优化历史（${(st.history ?? []).length}）`));
                const notice = st.notice ? h('div', {
                    className: `dpo-banner dpo-banner-${st.notice.kind}`, role: st.notice.kind === 'error' ? 'alert' : 'status', 'data-dsh-po-notice': st.notice.kind,
                }, st.notice.text) : null;
                let body;
                if (st.tab === 'history') {
                    body = h('div', { className: 'dpo-body', 'data-dsh-po-history': '' }, historyNewestFirst.length === 0
                        ? h('div', { className: 'dpo-empty' }, '还没有优化记录。输入你想优化的文字并点击「开始优化」后，记录会保存在当前会话。')
                        : historyNewestFirst.map((item) => {
                            const avg = item.scores?.length
                                ? (item.scores.reduce((sum, row) => sum + Number(row.score || 0), 0) / item.scores.length).toFixed(1)
                                : '-';
                            const rec = item.candidates?.find((c) => c.id === item.recommendedId) ?? item.candidates?.[0];
                            const isViewed = entry?.id === item.id;
                            return h('button', {
                                key: item.id, type: 'button', className: `dpo-history-item${isViewed ? ' dpo-history-viewing' : ''}`,
                                'data-dsh-po-history-item': item.id, onClick: () => openHistoryEntry(item),
                            }, h('div', { className: 'dpo-history-top' }, h('span', { className: 'dpo-history-id' }, item.id), h('span', { className: 'dpo-badge' }, strategyLabel(item.strategy)), item.parentId ? h('span', { className: 'dpo-badge' }, `迭代自 ${item.parentId}`) : null, h('span', { className: 'dpo-history-time' }, formatTime(item.at))), h('div', { className: 'dpo-history-original' }, `输入原文：${String(item.original).replace(/\s+/g, ' ').slice(0, 120)}${item.original.length > 120 ? '…' : ''}`), h('div', { className: 'dpo-history-meta' }, h('span', null, item.mode === 'quick' ? '快速模式 · 未评分' : `均分 ${avg}/5`), rec ? h('span', null, `改写 ${rec.id}：${String(rec.text).replace(/\s+/g, ' ').slice(0, 90)}${rec.text.length > 90 ? '…' : ''}`) : h('span', null, '旧记录：只评测，无改写结果'), h('span', { className: 'dpo-history-open' }, '点击查看 →')));
                        }));
                }
                else {
                    body = h('div', { className: 'dpo-body', 'data-dsh-po-result': st.phase }, isLoading ? h('div', { className: 'dpo-loading', role: 'status' }, h('span', { className: 'dpo-spinner' }), h('div', null, h('div', { className: 'dpo-loading-title' }, `正在按「${strategyLabel(st.strategy)}」优化这段话…`), h('div', { className: 'dpo-loading-sub' }, '只读取输入文字，不会改动输入框草稿或会话设置。可随时取消。')), h('button', { type: 'button', className: 'dpo-btn', 'data-dsh-po-action': 'cancel', onClick: () => { if (activeAbort)
                            activeAbort.abort(); } }, '取消本次优化')) : null, st.phase === 'error' ? h('div', { className: 'dpo-error-box', role: 'alert', 'data-dsh-po-error': '' }, h('div', { className: 'dpo-error-title' }, '这次没有优化成功'), h('div', null, st.error), h('div', { className: 'dpo-error-sub' }, '原文仍保留在上方与输入框中，可以直接修改后重试或更换优化方式。')) : null, st.phase === 'idle' && !isLoading ? h('div', { className: 'dpo-empty' }, '选择优化方式并点击「开始优化」。默认「增强补全」会把一句话补成完整需求；只想改错别字选「自然润色」。') : null, entry && st.phase === 'done' ? h('div', { className: 'dpo-result' }, stale ? h('div', { className: 'dpo-stale' }, '上方输入已修改：下方仍是上一次结果。点击「重新优化」生成新结果。') : null, h('div', { className: 'dpo-meta' }, h('span', { className: 'dpo-meta-id' }, entry.id), h('span', { className: 'dpo-badge' }, strategyLabel(entry.strategy)), entry.model ? h('span', { className: 'dpo-badge' }, `${entry.provider ?? ''}/${entry.model}`) : null, entry.parentId ? h('span', { className: 'dpo-badge' }, `基于 ${entry.parentId} 再优化`) : null, h('span', { className: 'dpo-meta-time' }, formatTime(entry.at)), h('span', { className: 'dpo-preview-badge' }, '仅预览 · 未写入输入框')), h('section', { className: 'dpo-section', 'aria-label': '输入原文' }, h('div', { className: 'dpo-section-head' }, h('span', null, '输入原文'), h('span', { className: 'dpo-section-hint' }, '保留不变，供对照与撤销')), h('pre', { className: 'dpo-original', 'data-dsh-po-original': '' }, entry.original)), entry.candidates.length === 0
                        ? h('div', { className: 'dpo-critique-note', 'data-dsh-po-candidate-empty': '' }, '这条旧记录只做了评测，没有可写入的改写结果。切换一种优化方式重新生成即可。')
                        : h('section', { className: 'dpo-section', 'aria-label': '改写结果' }, h('div', { className: 'dpo-section-head' }, h('span', null, '改写结果'), h('div', { className: 'dpo-candidate-tabs', role: 'tablist', 'aria-label': '改写版本' }, entry.candidates.map((item) => h('button', {
                            key: item.id, type: 'button', role: 'tab',
                            'aria-selected': candidate?.id === item.id ? 'true' : 'false',
                            className: `dpo-candidate-tab${candidate?.id === item.id ? ' dpo-candidate-tab-active' : ''}`,
                            'data-dsh-po-candidate-tab': item.id,
                            onClick: () => selectCandidate(item.id),
                        }, `${item.id} · ${item.label}${item.id === entry.recommendedId ? '（推荐）' : ''}`)))), h('pre', { className: 'dpo-candidate', 'data-dsh-po-candidate': candidate?.id ?? '' }, candidate?.text ?? '')), entry.scores.length > 0
                        ? h('section', { className: 'dpo-section', 'aria-label': '表达评分' }, h('div', { className: 'dpo-section-head' }, h('span', null, '表达评分', entry.candidates.length > 0 && candidate ? h('span', { className: 'dpo-section-hint' }, `评价改写 ${candidate.id}`) : h('span', { className: 'dpo-section-hint' }, '评价原文')), h('span', { className: 'dpo-score-total' }, `满分 5 · 均分 ${(entry.scores.reduce((sum, row) => sum + Number(row.score || 0), 0) / Math.max(1, entry.scores.length)).toFixed(1)}`)), h('div', { className: 'dpo-scores', 'data-dsh-po-scores': '' }, entry.scores.map((row) => h('div', { key: row.key, className: 'dpo-score-row', 'data-dsh-po-score': row.key }, h('div', { className: 'dpo-score-name' }, row.label), h('div', { className: 'dpo-score-value' }, h('strong', null, Number(row.score).toFixed(1).replace(/\.0$/, '')), h('span', { className: 'dpo-score-max' }, '/5')), h(ScoreMeter, { value: row.score }), h('div', { className: 'dpo-score-reason' }, row.reason)))))
                        : h('div', { className: 'dpo-empty', 'data-dsh-po-quick-note': '' }, '这是一键快速模式的结果，未生成五维评分；可在面板里换一种方式重新优化，或点「基于此结果再优化」。'), h('div', { className: 'dpo-summary', 'data-dsh-po-summary': '' }, h('span', { className: 'dpo-summary-label' }, '改动说明'), h('span', null, entry.summary)), entry.candidates.length > 0
                        ? h('section', { className: 'dpo-section', 'aria-label': 'Diff' }, h('div', { className: 'dpo-section-head' }, h('span', null, `对照 · 输入原文 → 改写 ${candidate?.id ?? ''}`), h('span', { className: 'dpo-section-hint' }, '− 删除 / + 新增；保留内容不变')), h(DiffBlock, { text: st.diff, loading: st.diffLoading || !st.diff, stats: st.diffStats }))
                        : null, candidate ? h('div', { className: 'dpo-actions', 'data-dsh-po-actions': '' }, h('button', { type: 'button', className: 'dpo-btn dpo-btn-primary', 'data-dsh-po-action': 'write', disabled: isBusy || currentDraft === candidate.text, title: '用改写结果替换输入框草稿；替换前自动保存快照，可点「撤销写回」恢复原文', onClick: () => { void handleWriteDraft(props, currentDraft); } }, st.busy === 'write' ? '写入中…' : '写入输入框'), h('button', { type: 'button', className: 'dpo-btn', 'data-dsh-po-action': 'copy', disabled: isBusy, onClick: () => { void handleCopy(); } }, st.busy === 'copy' ? '复制中…' : '复制结果'), h('button', { type: 'button', className: 'dpo-btn dpo-btn-ghost', 'data-dsh-po-action': 'iterate', disabled: isBusy, title: '把这份改写结果作为新的输入文字继续优化，旧记录仍保留在历史中', onClick: handleIterate }, '基于此结果再优化')) : null) : null);
                }
                const modal = h('div', { className: 'dpo-backdrop', onMouseDown: (event) => { if (event.target === event.currentTarget)
                        closePanel(); } }, h('div', { className: 'dpo-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': '优化输入', 'data-dsh-po-panel': '', 'data-dsh-po-phase': st.phase }, header, sourceSection, tabs, body, notice, h('div', { className: 'dpo-footer' }, h('span', { className: 'dpo-footer-hint' }, 'Esc 关闭 · 关闭不会改动输入框 · 原文与优化记录已保存在本机 DSH_HOME'))));
                if (typeof ReactDOM.createPortal === 'function')
                    return ReactDOM.createPortal(modal, document.body);
                return modal;
            }
            // -------------------------------------------------------------------
            // Style sheet
            // -------------------------------------------------------------------
            const CSS = `
.dpo-trigger{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,#3a3f4b);background:transparent;color:var(--dsw-alias-label-secondary,#b8bcc4);font-size:12px;line-height:1;white-space:nowrap;cursor:pointer;transition:background .12s,color .12s,border-color .12s;flex:0 0 auto}
.dpo-trigger:hover:not(:disabled){color:var(--dsw-alias-label-primary,#f2f3f5);background:var(--dsw-alias-bg-layer-2,#2a2d36);border-color:var(--dsw-alias-border-l2,#565b68)}
.dpo-trigger:focus-visible,.dpo-btn:focus-visible,.dpo-icon-btn:focus-visible,.dpo-chip:focus-visible,.dpo-tab:focus-visible,.dpo-candidate-tab:focus-visible,.dpo-history-item:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5b8def);outline-offset:2px}
.dpo-trigger[aria-pressed="true"]{color:var(--dsw-alias-brand-primary,#7aa2ff);border-color:var(--dsw-alias-brand-primary,#5b8def);background:var(--dsw-alias-bg-layer-2,#242936)}
.dpo-trigger:disabled{opacity:.45;cursor:default}
.dpo-trigger-running{color:var(--dsw-alias-brand-primary,#7aa2ff);border-color:var(--dsw-alias-brand-primary,#5b8def)}
#dpo-toast-root{position:fixed;right:18px;bottom:92px;z-index:2147482500;display:flex;flex-direction:column;gap:8px;max-width:min(560px,calc(100vw - 36px));pointer-events:none}
.dpo-toast{pointer-events:auto;display:flex;align-items:center;gap:8px;padding:9px 11px;border-radius:11px;border:1px solid var(--dsw-alias-border-l2,#3c4250);background:var(--dsw-alias-bg-overlay,#20232b);color:var(--dsw-alias-label-primary,#eceef2);font-family:inherit;font-size:12.5px;line-height:1.5;box-shadow:0 12px 36px rgba(0,0,0,.42);flex-wrap:wrap}
.dpo-toast-loading{border-color:var(--dsw-alias-brand-primary,#5b8def)}
.dpo-toast-success{border-color:var(--dsw-alias-state-success-primary,#4ade80)}
.dpo-toast-error{border-color:var(--dsw-alias-state-error-primary,#ff7b78)}
.dpo-toast-dot{width:8px;height:8px;border-radius:50%;background:currentColor;flex:0 0 auto;opacity:.85}
.dpo-toast-loading .dpo-toast-dot{background:var(--dsw-alias-brand-primary,#7aa2ff)}
.dpo-toast-text{flex:1 1 200px;min-width:0;word-break:break-word}
.dpo-toast-btn{flex:0 0 auto;border:1px solid var(--dsw-alias-border-l2,#414754);background:var(--dsw-alias-bg-layer-2,#262b36);color:var(--dsw-alias-label-primary,#eceef2);border-radius:7px;padding:4px 10px;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.dpo-toast-btn:hover{filter:brightness(1.14)}
.dpo-toast-btn-primary{border-color:var(--dsw-alias-brand-primary,#3461d1);background:var(--dsw-alias-brand-primary,#3461d1);color:#fff;font-weight:600}
.dpo-toast-close{flex:0 0 auto;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#9aa2b1);font-size:12px;line-height:1;cursor:pointer;padding:3px 5px;border-radius:6px}
.dpo-toast-close:hover{color:var(--dsw-alias-label-primary,#fff);background:var(--dsw-alias-bg-layer-2,#262b36)}
@media (max-width:520px){.dpo-trigger-label{display:none}}
.dpo-backdrop{position:fixed;inset:0;z-index:2147482000;display:flex;align-items:center;justify-content:center;padding:20px;box-sizing:border-box;background:rgba(0,0,0,.52);backdrop-filter:blur(2px)}
.dpo-modal{width:min(1040px,96vw);max-height:92vh;display:flex;flex-direction:column;overflow:hidden;box-sizing:border-box;background:var(--dsw-alias-bg-overlay,#20232b);color:var(--dsw-alias-label-primary,#eceef2);border:1px solid var(--dsw-alias-border-l2,#3c4250);border-radius:16px;box-shadow:0 24px 80px rgba(0,0,0,.5);font-family:inherit;font-size:14px;line-height:1.55;text-align:left}
.dpo-modal *{box-sizing:border-box}
.dpo-header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 18px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,#303541);flex:0 0 auto}
.dpo-title-wrap{display:flex;align-items:center;gap:10px;min-width:0}
.dpo-logo{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:10px;background:var(--dsw-alias-brand-primary,#3b66d4);color:#fff;flex:0 0 auto}
.dpo-title{font-size:16px;font-weight:650;letter-spacing:.2px}
.dpo-subtitle{font-size:12px;color:var(--dsw-alias-label-secondary,#a8afbd);margin-top:1px}
.dpo-header-actions{display:flex;align-items:center;gap:8px;flex:0 0 auto}
.dpo-icon-btn{width:30px;height:30px;border-radius:8px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary,#a8afbd);font-size:15px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center}
.dpo-icon-btn:hover{background:var(--dsw-alias-bg-layer-2,#2a2f3a);color:var(--dsw-alias-label-primary,#fff)}
.dpo-source{padding:12px 18px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,#303541);flex:0 0 auto;background:var(--dsw-alias-bg-layer-1,#191c22)}
.dpo-label-row{display:flex;align-items:baseline;gap:10px;margin-bottom:5px;flex-wrap:wrap}
.dpo-label{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#a8afbd);letter-spacing:.2px}
.dpo-label-hint{font-size:11.5px;color:var(--dsw-alias-label-secondary,#8e96a6);opacity:.9}
.dpo-textarea{width:100%;resize:vertical;min-height:76px;max-height:190px;padding:9px 11px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,#3c4250);background:var(--dsw-alias-bg-base,#13151a);color:var(--dsw-alias-label-primary,#eceef2);font:inherit;font-size:13.5px;line-height:1.55;outline:none;display:block}
.dpo-textarea:focus{border-color:var(--dsw-alias-brand-primary,#5b8def);box-shadow:0 0 0 2px rgba(91,141,239,.22)}
.dpo-textarea:disabled{opacity:.7}
.dpo-strategy-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:9px}
.dpo-strategy-label{margin-right:2px}
.dpo-chip{border:1px solid var(--dsw-alias-border-l2,#3c4250);background:transparent;color:var(--dsw-alias-label-secondary,#b1b8c6);border-radius:999px;padding:3px 11px;font-size:12px;line-height:1.5;cursor:pointer;white-space:nowrap}
.dpo-chip:hover:not(:disabled){color:var(--dsw-alias-label-primary,#fff);border-color:var(--dsw-alias-brand-primary,#5b8def)}
.dpo-chip-active{background:var(--dsw-alias-brand-primary,#3b66d4);border-color:var(--dsw-alias-brand-primary,#3b66d4);color:#fff;font-weight:600}
.dpo-chip-active:hover:not(:disabled){color:#fff}
.dpo-chip:disabled{opacity:.55;cursor:default}
.dpo-go{margin-left:auto}
.dpo-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;padding:6px 13px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,#414754);background:var(--dsw-alias-bg-layer-2,#262b36);color:var(--dsw-alias-label-primary,#eceef2);font:inherit;font-size:12.5px;font-weight:500;line-height:1.4;cursor:pointer;white-space:nowrap;transition:filter .12s,background .12s,border-color .12s}
.dpo-btn:hover:not(:disabled){filter:brightness(1.12);border-color:var(--dsw-alias-border-l2,#5a6172)}
.dpo-btn:disabled{opacity:.45;cursor:default;filter:none}
.dpo-btn-primary{background:var(--dsw-alias-brand-primary,#3461d1);border-color:var(--dsw-alias-brand-primary,#3461d1);color:#fff;font-weight:600}
.dpo-btn-primary:hover:not(:disabled){background:var(--dsw-alias-brand-primary,#4270e0);border-color:var(--dsw-alias-brand-primary,#4270e0)}
.dpo-btn-warn{border-color:var(--dsw-alias-state-warn-primary,#c88a1f);color:var(--dsw-alias-state-warn-primary,#f0b65a);background:transparent}
.dpo-btn-undo{border-color:var(--dsw-alias-state-warn-primary,#c88a1f);color:var(--dsw-alias-state-warn-primary,#f0b65a);background:transparent;font-size:12px;padding:4px 11px}
.dpo-btn-ghost{background:transparent;border-color:transparent;color:var(--dsw-alias-label-secondary,#a8afbd)}
.dpo-btn-ghost:hover:not(:disabled){color:var(--dsw-alias-label-primary,#fff);background:var(--dsw-alias-bg-layer-2,#262b36)}
.dpo-tabs{display:flex;align-items:center;gap:4px;padding:8px 18px 0;flex:0 0 auto;border-bottom:1px solid var(--dsw-alias-border-l1,#2b303a)}
.dpo-tab{border:0;background:transparent;color:var(--dsw-alias-label-secondary,#9aa2b1);padding:6px 11px 8px;font:inherit;font-size:12.5px;font-weight:550;border-bottom:2px solid transparent;margin-bottom:-1px;cursor:pointer;white-space:nowrap}
.dpo-tab:hover{color:var(--dsw-alias-label-primary,#fff)}
.dpo-tab-active{color:var(--dsw-alias-brand-primary,#7aa2ff);border-bottom-color:var(--dsw-alias-brand-primary,#5b8def)}
.dpo-active-pill{margin-left:auto;font-size:11.5px;color:var(--dsw-alias-state-success-primary,#4ade80);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:52%}
.dpo-body{padding:14px 18px 10px;overflow-y:auto;flex:1 1 auto;min-height:140px;overscroll-behavior:contain}
.dpo-empty{padding:28px 18px;text-align:center;color:var(--dsw-alias-label-secondary,#9aa2b1);font-size:13px;border:1px dashed var(--dsw-alias-border-l2,#3c4250);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#181b21);margin:4px 0 12px}
.dpo-loading,.dpo-error-box{display:flex;align-items:center;gap:12px;padding:18px 16px;border-radius:12px;margin:4px 0 12px;border:1px solid var(--dsw-alias-border-l2,#3c4250);background:var(--dsw-alias-bg-layer-1,#181b21);flex-wrap:wrap}
.dpo-loading-title{font-weight:600;font-size:13.5px}
.dpo-loading-sub{font-size:12px;color:var(--dsw-alias-label-secondary,#9aa2b1);margin-top:2px}
.dpo-loading .dpo-btn{margin-left:auto}
.dpo-error-box{display:block;border-color:var(--dsw-alias-state-error-primary,#d9534f);background:transparent}
.dpo-error-title{font-weight:650;color:var(--dsw-alias-state-error-primary,#ff7b78);margin-bottom:4px}
.dpo-error-sub{font-size:12px;color:var(--dsw-alias-label-secondary,#9aa2b1);margin-top:6px}
.dpo-spinner{display:inline-block;width:18px;height:18px;border-radius:50%;border:2px solid rgba(125,150,200,.3);border-top-color:var(--dsw-alias-brand-primary,#6f9cff);animation:dpo-spin .8s linear infinite;flex:0 0 auto}
.dpo-spinner-sm{width:12px;height:12px}
@keyframes dpo-spin{to{transform:rotate(360deg)}}
.dpo-stale{padding:7px 11px;border-radius:8px;background:rgba(200,138,31,.14);border:1px solid rgba(200,138,31,.4);color:var(--dsw-alias-state-warn-primary,#f0b65a);font-size:12.5px;margin-bottom:10px}
.dpo-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:11px;font-size:12px;color:var(--dsw-alias-label-secondary,#9aa2b1)}
.dpo-meta-id{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-weight:600;color:var(--dsw-alias-label-primary,#dfe3ea)}
.dpo-meta-time{margin-left:auto}
.dpo-preview-badge{font-size:11px;padding:1px 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,#444c5c);color:var(--dsw-alias-label-secondary,#a8afbd)}
.dpo-badge{display:inline-block;font-size:11px;line-height:1.55;padding:1px 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,#414858);color:var(--dsw-alias-label-secondary,#b4bccb);white-space:nowrap}
.dpo-badge-ok{color:var(--dsw-alias-state-success-primary,#4ade80);border-color:currentColor}
.dpo-section{margin-bottom:12px}
.dpo-section-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:5px;flex-wrap:wrap;font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-secondary,#aab2c1)}
.dpo-section-hint{font-weight:400;font-size:11.5px;color:var(--dsw-alias-label-secondary,#8790a1);margin-left:6px}
.dpo-score-total{font-weight:400;font-size:11.5px;color:var(--dsw-alias-label-secondary,#8790a1)}
.dpo-original,.dpo-candidate{margin:0;padding:10px 12px;border-radius:10px;background:var(--dsw-alias-bg-base,#13151a);border:1px solid var(--dsw-alias-border-l1,#2c313c);white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Cascadia Mono',monospace;font-size:12.5px;line-height:1.62;color:var(--dsw-alias-label-primary,#dfe4ec);max-height:190px;overflow:auto}
.dpo-original{opacity:.88}
.dpo-candidate{border-color:rgba(91,141,239,.45);max-height:240px}
.dpo-candidate-tabs{display:flex;gap:5px;flex-wrap:wrap}
.dpo-candidate-tab{border:1px solid var(--dsw-alias-border-l2,#3c4250);background:transparent;color:var(--dsw-alias-label-secondary,#b1b8c6);border-radius:7px;padding:2px 9px;font:inherit;font-size:11.5px;font-weight:500;cursor:pointer;white-space:nowrap}
.dpo-candidate-tab-active{background:rgba(91,141,239,.18);border-color:var(--dsw-alias-brand-primary,#5b8def);color:var(--dsw-alias-brand-primary,#9dbcff);font-weight:600}
.dpo-critique-note{padding:11px 13px;border-radius:10px;border:1px dashed var(--dsw-alias-border-l2,#3c4250);color:var(--dsw-alias-label-secondary,#a8afbd);font-size:12.5px;margin-bottom:12px}
.dpo-scores{border:1px solid var(--dsw-alias-border-l1,#2e3440);border-radius:11px;overflow:hidden;background:var(--dsw-alias-bg-base,#14171d)}
.dpo-score-row{display:grid;grid-template-columns:92px 46px 64px 1fr;align-items:center;gap:8px;padding:7px 11px;border-bottom:1px solid var(--dsw-alias-border-l1,#272c36);font-size:12.5px}
.dpo-score-row:last-child{border-bottom:0}
.dpo-score-name{font-weight:600;color:var(--dsw-alias-label-primary,#dfe3ea);white-space:nowrap}
.dpo-score-value{white-space:nowrap;color:var(--dsw-alias-label-primary,#e8ecf3);font-variant-numeric:tabular-nums}
.dpo-score-max{font-size:11px;color:var(--dsw-alias-label-secondary,#8b94a5);margin-left:1px}
.dpo-meter{display:inline-flex;gap:2px;align-items:center}
.dpo-meter-dot{width:9px;height:7px;border-radius:2px;background:rgba(125,140,170,.24);display:inline-block}
.dpo-meter-on{background:var(--dsw-alias-brand-primary,#5b8def)}
.dpo-score-reason{color:var(--dsw-alias-label-secondary,#b7bfce);line-height:1.5;min-width:0;word-break:break-word}
.dpo-summary{display:flex;gap:9px;align-items:baseline;padding:8px 11px;border-radius:10px;background:var(--dsw-alias-bg-layer-2,#222733);border:1px solid var(--dsw-alias-border-l1,#303644);font-size:12.5px;line-height:1.55;margin-bottom:12px;word-break:break-word}
.dpo-summary-label{font-weight:650;color:var(--dsw-alias-label-secondary,#9ea7b8);white-space:nowrap;flex:0 0 auto}
.dpo-diff-stats{display:flex;gap:10px;align-items:center;font-size:11.5px;margin-bottom:4px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.dpo-stat-add{color:var(--dsw-alias-state-success-primary,#4ade80)}
.dpo-stat-del{color:var(--dsw-alias-state-error-primary,#ff7b78)}
.dpo-stat-ctx{color:var(--dsw-alias-label-secondary,#8790a1)}
.dpo-diff{margin:0;padding:9px 0;border-radius:10px;background:var(--dsw-alias-bg-base,#111318);border:1px solid var(--dsw-alias-border-l1,#2c313c);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Cascadia Mono',monospace;font-size:12px;line-height:1.58;max-height:230px;overflow:auto;white-space:pre;color:var(--dsw-alias-label-secondary,#c1c8d4);tab-size:2}
.dpo-diff-empty{display:flex;align-items:center;gap:8px;padding:12px;font-family:inherit;white-space:normal}
.dpo-diff-line{display:block;padding:0 11px}
.dpo-diff-file{color:var(--dsw-alias-label-secondary,#96a0b2);font-weight:600}
.dpo-diff-hunk{color:var(--dsw-alias-brand-primary,#8fb1ff);background:rgba(91,141,239,.1)}
.dpo-diff-add{color:var(--dsw-alias-state-success-primary,#6ee7a0);background:rgba(34,197,94,.12)}
.dpo-diff-del{color:var(--dsw-alias-state-error-primary,#ff8a87);background:rgba(239,68,68,.12)}
.dpo-diff-same{padding:6px 11px;color:var(--dsw-alias-label-secondary,#8790a1)}
.dpo-apply-area{margin-top:4px}
.dpo-confirm{border:1px solid var(--dsw-alias-border-l2,#46506a);background:var(--dsw-alias-bg-layer-2,#222836);border-radius:12px;padding:12px 13px;margin-bottom:10px}
.dpo-confirm-title{font-weight:650;font-size:13px;margin-bottom:7px}
.dpo-radio-row{display:flex;flex-direction:column;gap:5px;margin-bottom:8px}
.dpo-radio{display:flex;align-items:center;gap:7px;font-size:12.5px;cursor:pointer;color:var(--dsw-alias-label-primary,#dfe3ea)}
.dpo-radio input{accent-color:var(--dsw-alias-brand-primary,#5b8def);cursor:pointer}
.dpo-warn-line{font-size:12px;line-height:1.55;color:var(--dsw-alias-state-warn-primary,#f0b65a);margin-bottom:9px}
.dpo-confirm-buttons{display:flex;gap:8px;justify-content:flex-end}
.dpo-actions{display:flex;gap:7px;flex-wrap:wrap;align-items:center;padding-bottom:4px}
.dpo-banner{padding:9px 18px;font-size:12.5px;line-height:1.55;border-top:1px solid var(--dsw-alias-border-l1,#2c313c);flex:0 0 auto}
.dpo-banner-success{background:rgba(34,197,94,.1);color:var(--dsw-alias-state-success-primary,#65d98d)}
.dpo-banner-error{background:rgba(239,68,68,.1);color:var(--dsw-alias-state-error-primary,#ff8985)}
.dpo-banner-info{background:rgba(91,141,239,.1);color:var(--dsw-alias-label-primary,#b9c9ef)}
.dpo-footer{padding:8px 18px 10px;flex:0 0 auto;border-top:1px solid var(--dsw-alias-border-l1,#2c313c);background:var(--dsw-alias-bg-layer-1,#191c22)}
.dpo-footer-hint{font-size:11px;color:var(--dsw-alias-label-secondary,#7d8697)}
.dpo-history-item{display:block;width:100%;text-align:left;font:inherit;color:inherit;background:var(--dsw-alias-bg-layer-1,#191d25);border:1px solid var(--dsw-alias-border-l1,#2e3542);border-radius:11px;padding:10px 12px;margin-bottom:8px;cursor:pointer;transition:border-color .12s,background .12s}
.dpo-history-item:hover{border-color:var(--dsw-alias-brand-primary,#5b8def);background:var(--dsw-alias-bg-layer-2,#222836)}
.dpo-history-viewing{border-color:var(--dsw-alias-brand-primary,#5b8def)}
.dpo-history-top{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:5px}
.dpo-history-id{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;font-weight:600}
.dpo-history-time{margin-left:auto;font-size:11.5px;color:var(--dsw-alias-label-secondary,#8d97a8)}
.dpo-history-original{font-size:12.5px;color:var(--dsw-alias-label-primary,#d5dbe6);margin-bottom:4px;word-break:break-word}
.dpo-history-meta{display:flex;gap:10px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary,#8d97a8)}
.dpo-history-open{margin-left:auto;color:var(--dsw-alias-brand-primary,#7aa2ff)}
@media (max-width:720px){.dpo-backdrop{padding:8px}.dpo-modal{max-height:96vh;width:98vw}.dpo-header,.dpo-source,.dpo-body,.dpo-footer,.dpo-tabs{padding-left:12px;padding-right:12px}.dpo-score-row{grid-template-columns:82px 40px 58px 1fr;gap:5px}.dpo-go{margin-left:0}.dpo-subtitle{display:none}}
@media (prefers-reduced-motion:reduce){.dpo-spinner{animation:none}.dpo-trigger,.dpo-btn,.dpo-history-item{transition:none}}
`;
            function installStyles() {
                const existing = document.getElementById('dsh-optimize-input-style');
                if (existing)
                    existing.remove();
                const style = document.createElement('style');
                style.id = 'dsh-optimize-input-style';
                style.textContent = CSS;
                (document.head ?? document.documentElement).appendChild(style);
                return () => { style.remove(); };
            }
            function apply(ctx) {
                if (ctx && typeof ctx.effect === 'function')
                    ctx.effect(installStyles, 'optimize-input: client styles');
                else
                    installStyles();
                if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function' || typeof ctx.slots.register !== 'function')
                    return;
                ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
                    name: 'conversation.input.left', id: 'optimize-input-button', order: 30,
                }, OptimizeButton));
                ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
                    name: 'conversation.input.overlay', id: 'optimize-input-panel', order: 30,
                }, OptimizerOverlay));
            }
            const exported = { name: PLUGIN_ID, inject: ['slots'], apply };
            exported.__testing = { OptimizeButton, OptimizerOverlay, openForSession, closePanel, startOptimize, triggerQuickOptimize, hideToast };
            return exported;
        },
    });
})();
