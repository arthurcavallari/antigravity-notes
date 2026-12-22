/**
 * @fileoverview Notes shell coordinator: Chrome Bar, Workbench split sash, Settings popover, SSE stream, and Hangar/host sync.
 */
(function (win) {
  const doc = win.document;
  const ui = win.AgyUI;
  const Notes = (win.Notes = win.Notes || {});
  const URLSearchParamsCtor = win.URLSearchParams || URLSearchParams;
  const setTimer = typeof win.setTimeout === 'function' ? win.setTimeout.bind(win) : setTimeout;
  const clearTimer = typeof win.clearTimeout === 'function' ? win.clearTimeout.bind(win) : clearTimeout;
  const STATE_POLL_INTERVAL_MS = 1500;

  let sseSub = null;
  let fallbackEs = null;
  let pollActive = false;
  let pollTimer = null;
  let pollInFlight = false;
  let pollGeneration = 0;
  let mutationEpoch = 0;
  let applyingFromPoller = false;
  let lastPollVersion = null;
  let lastPollJson = '';
  let unsubWorkspace = null;
  const cleanups = [];

  if (typeof Notes.applyServerState === 'function' && !Notes.applyServerState._wrappedByAppPoller) {
    const baseApplyServerState = Notes.applyServerState;
    const wrappedApplyServerState = function wrappedApplyServerState(next, version) {
      if (!applyingFromPoller && next && typeof next === 'object') {
        mutationEpoch += 1;
        if (typeof version === 'number') {
          lastPollVersion = version;
        }
        try {
          lastPollJson = JSON.stringify(next);
        } catch {
          lastPollJson = '';
        }
      }
      return baseApplyServerState(next, version);
    };
    wrappedApplyServerState._wrappedByAppPoller = true;
    Notes.applyServerState = wrappedApplyServerState;
  }

  function clampSplitRatio(val) {
    const num = Number(val);
    return Number.isFinite(num) ? Math.min(0.72, Math.max(0.26, num)) : 0.44;
  }

  function clearPollTimer() {
    if (pollTimer !== null) {
      clearTimer(pollTimer);
      pollTimer = null;
    }
  }

  function resolveUiAuthToken() {
    return (
      (typeof win.__ANTIGRAVITY_SIDECAR_CONFIG__?.token === 'string' && win.__ANTIGRAVITY_SIDECAR_CONFIG__.token)
      || Notes.getEffectiveSearchParams?.().get('token')
      || win.__AGY_TOKEN__
      || ''
    );
  }

  function pollStateOnce() {
    clearPollTimer();
    if (!pollActive || pollInFlight || !Notes.state.hostVisible || doc.hidden) {
      return;
    }
    const doFetch = typeof win.sidecar?.fetch === 'function'
      ? win.sidecar.fetch.bind(win.sidecar)
      : typeof win.fetch === 'function'
        ? win.fetch.bind(win)
        : typeof fetch === 'function'
          ? fetch
          : null;
    if (!doFetch) {
      return;
    }
    const gen = pollGeneration;
    const epoch = mutationEpoch;
    const tok = resolveUiAuthToken();
    pollInFlight = true;
    Promise.resolve(
      doFetch('/api/state', {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-Sidecar-Background-Poll': '1',
          ...(tok ? { 'X-Sidecar-Token': tok } : {}),
        },
      })
    )
      .then(async (res) => {
        if (!pollActive || gen !== pollGeneration || epoch !== mutationEpoch) {
          return;
        }
        if (!res || !res.ok) {
          lastPollVersion = null;
          lastPollJson = '';
          return;
        }
        const data = await res.json().catch(() => null);
        if (
          !pollActive
          || gen !== pollGeneration
          || epoch !== mutationEpoch
          || !data
          || typeof data !== 'object'
          || data.ok === false
        ) {
          return;
        }
        const nextState = data.state !== undefined ? data.state : null;
        if (!nextState || typeof nextState !== 'object') {
          return;
        }
        const nextVer = typeof data.version === 'number' ? data.version : null;
        let nextJson = '';
        try {
          nextJson = JSON.stringify(nextState);
        } catch {}
        if (nextVer !== lastPollVersion || nextJson !== lastPollJson) {
          lastPollVersion = nextVer;
          lastPollJson = nextJson;
          applyingFromPoller = true;
          try {
            Notes.applyServerState(nextState, nextVer ?? Notes.state.version);
          } finally {
            applyingFromPoller = false;
          }
        }
      })
      .catch(() => {
        if (pollActive && gen === pollGeneration && epoch === mutationEpoch) {
          lastPollVersion = null;
          lastPollJson = '';
        }
      })
      .finally(() => {
        if (gen !== pollGeneration) {
          return;
        }
        pollInFlight = false;
        if (pollActive && Notes.state.hostVisible && !doc.hidden && pollTimer === null) {
          pollTimer = setTimer(() => {
            pollTimer = null;
            pollStateOnce();
          }, STATE_POLL_INTERVAL_MS);
        }
      });
  }

  function startStatePoller() {
    pollActive = true;
    pollStateOnce();
  }

  function connectSse() {
    disconnectSse();
    if (!Notes.state.hostVisible) {
      return;
    }
    const isBlobFrame = /^blob:/i.test(String(win.location?.href || ''));
    const has238Shell = typeof win.AgyShell?.setTabTitle === 'function';
    if (typeof win.AgyShell?.subscribeStateSyncEvents === 'function' && (!isBlobFrame || has238Shell)) {
      if (has238Shell) {
        sseSub = win.AgyShell.subscribeStateSyncEvents({
          url: '/api/events',
          immediate: true,
          pauseWhenHidden: true,
          getConversationId: () => Notes.state.rawConversationId,
          onStateEvent: (st, ver) => Notes.applyServerState(st, ver),
        });
        return;
      }
      const OrigES = win.EventSource;
      if (typeof OrigES !== 'function') {
        startStatePoller();
        return;
      }
      let stubbedEs = false;
      const triggerStubFallback = () => {
        stubbedEs = true;
        if (sseSub) {
          const sub = sseSub;
          sseSub = null;
          sub.close?.();
          if (Notes.state.hostVisible) {
            startStatePoller();
          }
        }
      };
      const PatchedProbeES = function PatchedProbeES(...args) {
        let inst;
        try {
          inst = new OrigES(...args);
        } catch (err) {
          triggerStubFallback();
          throw err;
        }
        if (inst.readyState === 2) {
          triggerStubFallback();
        }
        return inst;
      };
      const ownDesc = Object.getOwnPropertyDescriptor(win, 'EventSource');
      let installedProbe = false;
      try {
        Object.defineProperty(win, 'EventSource', {
          configurable: true,
          writable: true,
          value: PatchedProbeES,
        });
        installedProbe = win.EventSource === PatchedProbeES;
      } catch {
        installedProbe = false;
      }
      if (!installedProbe) {
        startStatePoller();
        return;
      }
      try {
        sseSub = win.AgyShell.subscribeStateSyncEvents({
          url: '/api/events',
          immediate: true,
          pauseWhenHidden: true,
          getConversationId: () => Notes.state.rawConversationId,
          onStateEvent: (st, ver) => Notes.applyServerState(st, ver),
        });
      } finally {
        try {
          if (ownDesc) {
            Object.defineProperty(win, 'EventSource', ownDesc);
          } else {
            delete win.EventSource;
            if (win.EventSource !== OrigES) {
              Object.defineProperty(win, 'EventSource', {
                configurable: true,
                writable: true,
                value: OrigES,
              });
            }
          }
        } catch {}
      }
      if (stubbedEs) {
        sseSub?.close?.();
        sseSub = null;
        startStatePoller();
      }
      return;
    }
    if (isBlobFrame && !has238Shell) {
      startStatePoller();
      return;
    }
    const ESCtor = win.EventSource;
    if (typeof ESCtor !== 'function') {
      startStatePoller();
      return;
    }
    let es = null;
    try {
      const token = resolveUiAuthToken();
      const qp = new URLSearchParamsCtor();
      if (token) {
        qp.set('token', token);
      }
      if (Notes.state.conversationId) {
        qp.set('conversationId', Notes.state.conversationId);
      }
      qp.set('clientId', `notes-${Date.now().toString(36)}`);
      es = new ESCtor(`/api/events?${qp.toString()}`);
    } catch {
      startStatePoller();
      return;
    }
    if (es.readyState === 2) {
      try {
        es.close?.();
      } catch {}
      startStatePoller();
      return;
    }
    const onSseEvent = (ev) => {
      try {
        const parsed = JSON.parse(ev.data);
        Notes.applyServerState(parsed?.state ?? parsed, parsed?.version);
      } catch {}
    };
    es.onmessage = onSseEvent;
    es.addEventListener?.('state', onSseEvent);
    es.addEventListener?.('state_changed', onSseEvent);
    fallbackEs = es;
  }

  function disconnectSse() {
    pollActive = false;
    pollGeneration += 1;
    pollInFlight = false;
    clearPollTimer();
    lastPollVersion = null;
    lastPollJson = '';
    if (sseSub) {
      sseSub.close?.();
      sseSub = null;
    }
    if (fallbackEs) {
      try {
        fallbackEs.close?.();
      } catch {}
      fallbackEs = null;
    }
  }

  function switchSurface(nextSurface) {
    if (!nextSurface || nextSurface === Notes.state.surface) {
      return;
    }
    Notes.flushPendingScratchpadSave?.();
    Notes.state.surface = nextSurface;
    Notes.renderAll();
  }

  function renderChromeAndSettings() {
    const { state } = Notes;
    const appEl = doc.getElementById('notes-app');
    if (!appEl) {
      return;
    }

    const colorStyle = state.settings.cardColorStyle || 'wash';
    const wbMode = state.settings.workbenchMode || 'split';
    const splitRatio = clampSplitRatio(state.settings.workbenchSplitRatio);

    appEl.dataset.colorStyle = colorStyle;
    appEl.dataset.workbench = wbMode;
    appEl.style.setProperty('--notes-split-ratio', splitRatio.toFixed(3));

    const activeCount = Notes.filterVisibleCards('active').length;
    const countEl = doc.getElementById('stash-tab-count');
    if (countEl) {
      countEl.textContent = String(activeCount);
    }

    for (const tabBtn of doc.querySelectorAll('#main-tabs .agy-tab')) {
      const isAct = tabBtn.dataset.surface === state.surface;
      tabBtn.classList.toggle('active', isAct);
      tabBtn.setAttribute('aria-selected', String(isAct));
    }

    doc.getElementById('surface-stash')?.classList.toggle('hidden', state.surface !== 'stash');
    doc.getElementById('surface-scratchpad')?.classList.toggle('hidden', state.surface !== 'scratchpad');

    ui.createToggleGroup(
      doc.getElementById('workbench-toggle'),
      [
        { id: 'split', label: 'Split', title: 'Side-by-side Stash and Scratchpad' },
        { id: 'stash', label: 'Stash', count: activeCount, title: 'Prompt Stash' },
        { id: 'scratchpad', label: 'Scratchpad', title: 'Scratchpad' },
      ],
      {
        activeId: wbMode,
        onChange: async (id) => {
          Notes.flushPendingScratchpadSave?.();
          state.settings.workbenchMode = id;
          if (id === 'stash' || id === 'scratchpad') {
            state.surface = id;
          }
          Notes.renderAll();
          try {
            await Notes.mutate('settings-update', { workbenchMode: id });
          } catch (err) {
            ui.showToast(err?.message || 'Failed to update layout mode', { error: true });
          }
        },
      }
    );

    ui.createToggleGroup(
      doc.getElementById('color-style-toggle'),
      [
        { id: 'wash', label: 'Wash' },
        { id: 'stripe', label: 'Stripe' },
        { id: 'bold', label: 'Sticky' },
      ],
      {
        activeId: colorStyle,
        onChange: async (id) => {
          state.settings.cardColorStyle = id;
          appEl.dataset.colorStyle = id;
          try {
            await Notes.mutate('settings-update', { cardColorStyle: id });
          } catch (err) {
            ui.showToast(err?.message || 'Failed to update color style', { error: true });
          }
        },
      }
    );

    ui.createToggleGroup(
      doc.getElementById('enter-mode-toggle'),
      [
        { id: 'stash', label: 'Enter' },
        { id: 'newline', label: 'Ctrl+↵' },
      ],
      {
        activeId: state.settings.enterBehavior || 'stash',
        onChange: async (id) => {
          state.settings.enterBehavior = id;
          Notes.renderStashTab?.();
          try {
            await Notes.mutate('settings-update', { enterBehavior: id });
          } catch (err) {
            ui.showToast(err?.message || 'Failed to update submit chord', { error: true });
          }
        },
      }
    );

    const mcpRead = Boolean(state.settings.mcpRead);
    const mcpWrite = Boolean(state.settings.mcpWrite);
    ui.syncSwitchState(doc.getElementById('pin-toolbar-switch'), state.settings.pinToToolbar !== false);
    ui.syncSwitchState(doc.getElementById('mcp-read-switch'), mcpRead);
    ui.syncSwitchState(doc.getElementById('mcp-write-switch'), mcpWrite);

    const tokBadge = doc.getElementById('mcp-token-badge');
    if (tokBadge) {
      const estTok = (mcpRead ? 380 : 0) + (mcpWrite ? 460 : 0);
      tokBadge.textContent = estTok === 0 ? '0 tok' : `~${estTok} tok`;
      tokBadge.className = `agy-badge ${estTok === 0 ? 'off' : 'ok'}`;
    }
  }

  function installPopoverFallback(settingsBtn, settingsPopover) {
    if (!settingsBtn || !settingsPopover) {
      return;
    }
    const proto = win.HTMLElement?.prototype;
    if (proto && Object.hasOwn(proto, 'popover') && typeof settingsPopover.showPopover === 'function') {
      return;
    }
    settingsPopover.showPopover = () => settingsPopover.classList.add(':popover-open');
    settingsPopover.hidePopover = () => settingsPopover.classList.remove(':popover-open');
    settingsPopover.togglePopover = (force) => {
      if (force === undefined) {
        return settingsPopover.classList.toggle(':popover-open');
      }
      return settingsPopover.classList.toggle(':popover-open', Boolean(force));
    };
    const onBtnClick = () => settingsPopover.togglePopover();
    const onOutsideDown = (ev) => {
      if (!settingsPopover.classList.contains(':popover-open')) {
        return;
      }
      if (!settingsPopover.contains?.(ev.target) && !settingsBtn.contains?.(ev.target)) {
        settingsPopover.hidePopover();
      }
    };
    const onEsc = (ev) => {
      if (ev.key === 'Escape' && settingsPopover.classList.contains(':popover-open')) {
        ev.preventDefault?.();
        settingsPopover.hidePopover();
        settingsBtn.focus?.();
      }
    };
    settingsBtn.addEventListener('click', onBtnClick);
    doc.addEventListener?.('pointerdown', onOutsideDown);
    doc.addEventListener?.('keydown', onEsc);
    cleanups.push(() => {
      settingsBtn.removeEventListener('click', onBtnClick);
      doc.removeEventListener?.('pointerdown', onOutsideDown);
      doc.removeEventListener?.('keydown', onEsc);
    });
  }

  function applyThemePayloadFallback(payload) {
    if (!payload || typeof payload !== 'object') {
      return;
    }
    if (typeof win.AgyShell?.applyAgyThemeFromPayload === 'function') {
      win.AgyShell.applyAgyThemeFromPayload(payload);
      return;
    }
    const mode = payload.mode || (payload.isDark === false ? 'light' : 'dark');
    const isOnyx =
      Boolean(payload.cssVariables?.['--onyx-key'] || payload.cssVariables?.['--onyx-well'])
      || /onyx/i.test(String(payload.theme || payload.preset || ''));
    if (doc.documentElement) {
      doc.documentElement.dataset.theme = mode;
      const style = doc.documentElement.style;
      for (const [k, v] of Object.entries(payload.cssVariables || {})) {
        if (v) {
          style?.setProperty?.(k, String(v));
        }
      }
      if (!isOnyx) {
        style?.removeProperty?.('--onyx-key');
        style?.removeProperty?.('--onyx-well');
      }
      if (typeof payload.fontScale === 'number' && Number.isFinite(payload.fontScale) && !payload.cssVariables?.['--app-font-scale']) {
        style?.setProperty?.('--app-font-scale', String(payload.fontScale));
      }
    }
    if (doc.body) {
      if (isOnyx) {
        doc.body.setAttribute?.('data-newux-theme', 'onyx');
      } else {
        doc.body.removeAttribute?.('data-newux-theme');
      }
    }
  }

  async function syncHostTheme() {
    try {
      const themePayload = await Notes.apiCall('/api/theme', {});
      if (themePayload && typeof themePayload.cssVariables === 'object') {
        applyThemePayloadFallback(themePayload);
      }
    } catch {}
  }

  Notes.renderAll = function renderAll() {
    renderChromeAndSettings();
    Notes.renderStashTab?.();
    Notes.renderScratchpadTab?.();
  };

  async function boot() {
    doc.getElementById('icon-stash').innerHTML = ui.iconSvg('note_stack', 15);
    doc.getElementById('icon-pad').innerHTML = ui.iconSvg('edit_note', 15);
    const settingsBtn = doc.getElementById('settings-btn');
    const settingsPopover = doc.getElementById('settings-popover');
    const exportStashBtn = doc.getElementById('export-stash-btn');
    if (settingsBtn) {
      settingsBtn.innerHTML = ui.iconSvg('settings', 16);
    }
    if (exportStashBtn) {
      exportStashBtn.innerHTML = `${ui.iconSvg('download', 14)}<span>Export Stash (.md)</span>`;
    }

    installPopoverFallback(settingsBtn, settingsPopover);
    Notes.mountCombineModal?.();
    Notes.mountStashTab?.(doc.getElementById('surface-stash'));
    Notes.mountScratchpadTab?.(doc.getElementById('surface-scratchpad'));

    doc.getElementById('main-tabs')?.addEventListener('click', (ev) => {
      const target = ev.target?.nodeType === 1 ? ev.target : ev.target?.parentElement;
      const tab = target?.closest?.('[data-surface]');
      if (tab?.dataset?.surface) {
        switchSurface(tab.dataset.surface);
      }
    });

    const workbenchSash = doc.getElementById('workbench-sash');
    let pendingRatio = null;
    workbenchSash?.addEventListener('split-resize', (ev) => {
      const ratio = clampSplitRatio(ev.detail?.ratio);
      pendingRatio = ratio;
      Notes.state.settings.workbenchSplitRatio = ratio;
      doc.getElementById('notes-app')?.style.setProperty('--notes-split-ratio', ratio.toFixed(3));
    });
    workbenchSash?.addEventListener('split-resize-end', async () => {
      if (pendingRatio === null) {
        return;
      }
      const ratioToSave = Number(pendingRatio.toFixed(3));
      pendingRatio = null;
      try {
        await Notes.mutate('settings-update', { workbenchSplitRatio: ratioToSave });
      } catch (err) {
        ui.showToast(err?.message || 'Failed to save split ratio', { error: true });
      }
    });

    doc.getElementById('pin-toolbar-switch')?.addEventListener('change', async (ev) => {
      const checked = Boolean(ev.detail?.checked);
      const prev = Notes.state.settings.pinToToolbar !== false;
      Notes.state.settings.pinToToolbar = checked;
      renderChromeAndSettings();
      try {
        await Notes.mutate('settings-update', { pinToToolbar: checked });
        ui.showToast(checked ? 'Pinned Notes to toolbar' : 'Unpinned Notes from toolbar');
      } catch (err) {
        Notes.state.settings.pinToToolbar = prev;
        renderChromeAndSettings();
        ui.showToast(err?.message || 'Failed to update toolbar pin', { error: true });
      }
    });
    doc.getElementById('mcp-read-switch')?.addEventListener('change', async (ev) => {
      const checked = Boolean(ev.detail?.checked);
      Notes.state.settings.mcpRead = checked;
      renderChromeAndSettings();
      try {
        await Notes.mutate('settings-update', { mcpRead: checked });
      } catch (err) {
        ui.showToast(err?.message || 'Failed to update Agent Read', { error: true });
      }
    });
    doc.getElementById('mcp-write-switch')?.addEventListener('change', async (ev) => {
      const checked = Boolean(ev.detail?.checked);
      Notes.state.settings.mcpWrite = checked;
      renderChromeAndSettings();
      try {
        await Notes.mutate('settings-update', { mcpWrite: checked });
      } catch (err) {
        ui.showToast(err?.message || 'Failed to update Agent Write', { error: true });
      }
    });

    exportStashBtn?.addEventListener('click', () => {
      settingsPopover?.hidePopover?.();
      const menuAnchor = settingsBtn || exportStashBtn;
      Notes.openExportMenu?.(menuAnchor, () => {
        const cards = Notes.filterVisibleCards('all');
        const scopeLabel = Notes.state.stashFilter === 'all'
          ? 'All Notes'
          : Notes.state.stashFilter === 'chat'
            ? Notes.state.conversationTitle || 'This Chat'
            : Notes.state.projectName || Notes.state.workspaceName || 'Project';
        const content = Notes.exportStashMarkdown(cards, scopeLabel);
        return { filename: 'notes-stash.md', content };
      });
    });

    if (typeof win.sidecar?.onWorkspaceChange === 'function') {
      unsubWorkspace = win.sidecar.onWorkspaceChange((uris) => {
        Notes.flushPendingScratchpadSave?.();
        Notes.refreshContext({ workspaceUris: Array.isArray(uris) ? uris : [] }).catch(() => {});
      });
    }
    if (typeof win.AgyShell?.onArtifactCommentRemoved === 'function') {
      const unsubCommentRemoved = win.AgyShell.onArtifactCommentRemoved((removedId) => {
        Notes.handleComposerCommentRemoved?.(removedId);
      });
      if (typeof unsubCommentRemoved === 'function') {
        cleanups.push(unsubCommentRemoved);
      }
    }

    const onHostMessage = (ev) => {
      if (ev?.source && win.parent && ev.source !== win.parent && ev.source !== win) {
        return;
      }
      const d = ev?.data;
      if (!d || typeof d !== 'object') {
        return;
      }
      if (d.type === 'conversation-change') {
        Notes.flushPendingScratchpadSave?.();
        const nextConv = String(d.payload?.conversationId ?? d.conversationId ?? '').trim();
        Notes.state.rawConversationId = nextConv;
        Notes.state.isNewConversation = nextConv === '_new';
        Notes.state.conversationId = Notes.isRealConversationId(nextConv) ? nextConv : '';
        Notes.renderAll();
        Notes.refreshContext({ conversationId: nextConv }).catch(() => {});
      } else if (d.type === 'workspace-change' && typeof win.sidecar?.onWorkspaceChange !== 'function') {
        Notes.flushPendingScratchpadSave?.();
        const pl = d.payload || {};
        const uris = Array.isArray(pl.workspaceUris) ? pl.workspaceUris : Array.isArray(pl.uris) ? pl.uris : [];
        Notes.refreshContext({ workspaceUris: uris }).catch(() => {});
      } else if (d.type === 'sidecar-visibility') {
        const vis = typeof d.payload?.visible === 'boolean'
          ? d.payload.visible
          : typeof d.visible === 'boolean'
            ? d.visible
            : null;
        if (vis !== null && vis !== Notes.state.hostVisible) {
          if (!vis) {
            Notes.flushPendingScratchpadSave?.();
            Notes.state.hostVisible = false;
            disconnectSse();
          } else {
            Notes.state.hostVisible = true;
            connectSse();
            Notes.refreshContext().catch(() => {});
          }
        }
      } else if (d.type === 'artifact-comment-removed' && typeof win.AgyShell?.onArtifactCommentRemoved !== 'function') {
        Notes.handleComposerCommentRemoved?.(d.payload?.id ?? d.id);
      } else if (d.type === 'theme-change' && d.payload && !win.AgyShell) {
        applyThemePayloadFallback(d.payload);
      }
    };
    const onDocVisibility = () => {
      if (doc.hidden) {
        Notes.flushPendingScratchpadSave?.();
        if (pollActive) {
          clearPollTimer();
        }
      } else if (pollActive && Notes.state.hostVisible) {
        pollStateOnce();
      }
    };
    const onPageHide = () => {
      Notes.flushPendingScratchpadSave?.();
      disconnectSse();
    };
    const onExternalLinkClick = (ev) => {
      if (!ev || ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) {
        return;
      }
      if (typeof ev.button === 'number' && ev.button !== 0) {
        return;
      }
      const link = ev.target?.closest?.('a[href]');
      if (!link) return;
      const rawHref = String(link.getAttribute?.('href') || '').trim();
      if (!rawHref || rawHref.length > 8192 || !/^https?:\/\//i.test(rawHref)) {
        return;
      }
      // M-1: Only intercept external links when Antigravity 2.41.3+ preload provides window.sidecar.ui.openExternal.
      // On <= 2.39.0 hosts (window.parent !== window without ui.openExternal), letting <a target="_blank"> navigate natively
      // avoids black-holing links on hosts that have no 'open-external' listener.
      if (typeof win.sidecar?.ui?.openExternal !== 'function') return;
      let parsed;
      try {
        parsed = new (win.URL || URL)(rawHref);
      } catch {
        return;
      }
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.href.length > 8192) {
        return;
      }
      if (typeof win.AgyShell?.openExternal === 'function') {
        if (win.AgyShell.openExternal(parsed.href)) ev.preventDefault();
      } else {
        win.sidecar.ui.openExternal(parsed.href);
        ev.preventDefault();
      }
    };

    win.addEventListener?.('message', onHostMessage);
    doc.addEventListener?.('visibilitychange', onDocVisibility);
    doc.addEventListener?.('click', onExternalLinkClick);
    win.addEventListener?.('pagehide', onPageHide);
    cleanups.push(() => {
      win.removeEventListener?.('message', onHostMessage);
      doc.removeEventListener?.('visibilitychange', onDocVisibility);
      doc.removeEventListener?.('click', onExternalLinkClick);
      win.removeEventListener?.('pagehide', onPageHide);
    });

    Notes.renderAll();
    const themePromise = syncHostTheme();

    let initUris = [];
    if (typeof win.sidecar?.getWorkspaceUris === 'function') {
      try {
        const fetched = await win.sidecar.getWorkspaceUris();
        if (Array.isArray(fetched)) {
          initUris = fetched;
        }
      } catch {}
    }
    try {
      await Promise.all([Notes.refreshContext({ workspaceUris: initUris }), themePromise]);
    } catch {}
    connectSse();
  }

  Notes.connectSse = connectSse;
  Notes.disconnectSse = disconnectSse;
  Notes.destroy = () => {
    Notes.flushPendingScratchpadSave?.();
    disconnectSse();
    Notes.unmountScratchpadTab?.();
    Notes.closeSwatchMenu?.();
    Notes.closeCombineModal?.();
    ui.closeContextMenu?.(false);
    doc.querySelector?.('.agy-toast')?.remove?.();
    unsubWorkspace?.();
    unsubWorkspace = null;
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      fn?.();
    }
  };

  Notes.bootPromise = boot();
})(typeof window !== 'undefined' ? window : globalThis);
