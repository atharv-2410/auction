(function () {
  var COLORS = [160, 15, 210, 45, 285, 100, 340, 190, 70, 250, 125, 0];
  var collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  var supabaseScriptPromise = null;
  var configCachePromise = null;

  function tcolor(i) {
    return 'hsl(' + COLORS[(Math.abs(Number(i) || 0)) % COLORS.length] + ' 58% 46%)';
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fmt(n, settings) {
    var s = settings || { cur: '₹', unit: 'Lakh' };
    var val = Number(n) || 0;
    if (String(s.unit || '').trim().toLowerCase() === 'lakh' && val >= 100) {
      return s.cur + String(parseFloat((val / 100).toFixed(2))) + ' Cr';
    }
    return s.cur + val + (s.unit ? ' ' + s.unit : '');
  }

  function fmtTime(ms) {
    var sec = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
    var m = Math.floor(sec / 60);
    var r = sec % 60;
    return String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0');
  }

  function initials(name) {
    var parts = String(name || '?').trim().split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return String(name || '?').slice(0, 2).toUpperCase();
  }

  function toast(msg) {
    var el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.hidden = true; }, 2600);
  }

  async function api(url, opts) {
    var cfg = Object.assign({
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }
    }, opts || {});
    if (cfg.body && typeof cfg.body !== 'string') cfg.body = JSON.stringify(cfg.body);
    var res = await fetch(url, cfg);
    var data = {};
    try { data = await res.json(); } catch (_) {}
    if (!res.ok) {
      var err = new Error(data.error || ('Request failed (' + res.status + ')'));
      err.status = res.status;
      err.code = data.code;
      err.data = data;
      throw err;
    }
    return data;
  }

  function loadSupabaseSdk() {
    if (window.supabase && typeof window.supabase.createClient === 'function') {
      return Promise.resolve(window.supabase);
    }
    if (supabaseScriptPromise) return supabaseScriptPromise;
    supabaseScriptPromise = new Promise(function (resolve) {
      var existing = document.querySelector('script[src="/vendor/supabase.js"]');
      if (existing) {
        existing.addEventListener('load', function () { resolve(window.supabase || null); });
        existing.addEventListener('error', function () { resolve(null); });
        return;
      }
      var s = document.createElement('script');
      s.src = '/vendor/supabase.js';
      s.async = true;
      s.onload = function () { resolve(window.supabase || null); };
      s.onerror = function () { resolve(null); };
      document.head.appendChild(s);
    });
    return supabaseScriptPromise;
  }

  function getCachedConfig() {
    if (!configCachePromise) {
      configCachePromise = api('/api/config', { method: 'GET' }).catch(function () {
        configCachePromise = null;
        return null;
      });
    }
    return configCachePromise;
  }

  function skeletonHtml(label) {
    return '<div class="panel" aria-busy="true" aria-label="' + esc(label || 'Loading auction data') + '">' +
      '<div class="skel skel-title"></div>' +
      '<div class="skel skel-line" style="width:65%"></div>' +
      '<div class="grid3"><div class="skel skel-card"></div><div class="skel skel-card"></div><div class="skel skel-card"></div></div>' +
      '<div class="skel skel-card" style="height:140px"></div>' +
    '</div>';
  }

  function safeRender(container, renderFn, onRetry) {
    try {
      renderFn();
    } catch (err) {
      if (window.console && console.error) console.error('[render error]', err);
      if (!container) return;
      container.innerHTML = '<div class="panel" role="alert">' +
        '<h2>Display Error Recovered</h2>' +
        '<p class="hint">The interface caught an unexpected rendering issue (' + esc(err && err.message ? err.message : 'Unknown error') + '). Your auction session was preserved.</p>' +
        '<div class="row"><button type="button" class="btn pri" data-pad-retry>Retry View</button></div>' +
      '</div>';
      var btn = container.querySelector('[data-pad-retry]');
      if (btn && onRetry) {
        btn.addEventListener('click', function () { onRetry(); });
      }
    }
  }

  function installGlobalErrorHandlers(onRecoverableError) {
    if (installGlobalErrorHandlers._done) return;
    installGlobalErrorHandlers._done = true;
    window.addEventListener('unhandledrejection', function (ev) {
      if (ev && ev.reason && ev.reason.status && ev.reason.status >= 400 && ev.reason.status < 500) {
        return;
      }
      if (window.console && console.error) console.error('[unhandledrejection]', ev.reason);
      if (onRecoverableError) onRecoverableError(ev.reason);
    });
    window.addEventListener('error', function (ev) {
      if (window.console && console.error) console.error('[window.error]', ev.error || ev.message);
      if (onRecoverableError) onRecoverableError(ev.error || ev.message);
    });
  }

  function initDialogFallback() {
    if ('closedBy' in HTMLDialogElement.prototype) return;
    document.querySelectorAll('dialog[closedby="any"]').forEach(function (dialog) {
      if (dialog.dataset.fbBound) return;
      dialog.dataset.fbBound = '1';
      var outside = function (e) {
        var r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      var pressedOutside = false;
      dialog.addEventListener('pointerdown', function (e) { pressedOutside = outside(e); });
      dialog.addEventListener('pointerup', function (e) { if (pressedOutside && outside(e)) dialog.close(); });
    });
  }

  function sortBtn(tableId, label, type, numCls) {
    return '<th scope="col"' + (numCls ? ' class="num"' : '') + ' data-type="' + type + '">' +
      '<button type="button" class="sortbtn" commandfor="' + tableId + '" command="--sort" aria-description="Sortable">' +
      esc(label) + '<span class="sorticon" aria-hidden="true"></span></button></th>';
  }

  function bindSortableTables(root) {
    var scope = root || document;
    scope.querySelectorAll('table[id]').forEach(function (table) {
      if (table.dataset.sortBound) return;
      table.dataset.sortBound = '1';
      var sortBy = function (button) {
        var th = button.closest('th');
        var tbody = table.tBodies[0];
        if (!th || !tbody) return;
        var dir = th.getAttribute('aria-sort') === 'ascending' ? 'descending' : 'ascending';
        for (var i = 0; i < table.tHead.rows[0].cells.length; i++) {
          table.tHead.rows[0].cells[i].removeAttribute('aria-sort');
        }
        th.setAttribute('aria-sort', dir);
        var idx = th.cellIndex;
        var type = th.dataset.type || 'text';
        var factor = dir === 'ascending' ? 1 : -1;
        var rows = Array.prototype.slice.call(tbody.rows).sort(function (a, b) {
          var ca = a.cells[idx], cb = b.cells[idx];
          var va = ca.dataset.value != null ? ca.dataset.value : ca.textContent.trim();
          var vb = cb.dataset.value != null ? cb.dataset.value : cb.textContent.trim();
          if (type === 'number') return factor * ((parseFloat(va) || 0) - (parseFloat(vb) || 0));
          return factor * collator.compare(va, vb);
        });
        rows.forEach(function (row) {
          if (tbody.moveBefore) tbody.moveBefore(row, null);
          else tbody.appendChild(row);
        });
        var st = document.getElementById(table.id + '-status');
        if (st) st.textContent = 'Sorted by ' + button.textContent.trim() + ', ' + dir + ', ' + rows.length + ' rows';
      };
      table.addEventListener('command', function (ev) {
        if (ev.command === '--sort' && ev.source) sortBy(ev.source);
      });
      if (!('commandForElement' in HTMLButtonElement.prototype)) {
        table.tHead.querySelectorAll('button[command="--sort"]').forEach(function (b) {
          b.addEventListener('click', function () { sortBy(b); });
        });
      }
    });
  }

  function createRealtimeSync(onState, onConn, options) {
    var opts = options || {};
    var scope = opts.scope || '';
    var clockOffset = 0;
    var es = null;
    var pollTimer = null;
    var retryTimer = null;
    var rtRetryTimer = null;
    var sbClient = null;
    var rtChannel = null;
    var rtAuctionId = null;
    var rtConnected = false;
    var rtRetries = 0;
    var rtDebounce = null;
    var closed = false;
    var inFlightRefresh = null;
    var authEpoch = 0;
    var nextReqSeq = 0;
    var appliedSeq = 0;
    var latestUpdatedAt = 0;
    var refreshFailures = 0;

    function isValidState(st) {
      return Boolean(st && typeof st === 'object' && st.auction && st.auction.id && Array.isArray(st.teams));
    }

    function querySuffix() {
      return scope ? ('?scope=' + encodeURIComponent(scope)) : '';
    }

    function applyState(data, seq, epoch) {
      if (closed || !isValidState(data)) return false;
      if (epoch != null && epoch !== authEpoch) return false;
      if (seq != null && seq < appliedSeq) return false;
      if (seq != null) appliedSeq = seq;
      if (data.updatedAt && Number(data.updatedAt) > latestUpdatedAt) {
        latestUpdatedAt = Number(data.updatedAt);
      }
      if (data.serverTime) {
        clockOffset = data.serverTime - Date.now();
      }
      onState(data, clockOffset);
      if (data.auction && data.auction.id && !rtChannel) {
        ensureRealtime(data.auction.id);
      } else if (data.auction && data.auction.id && rtAuctionId && data.auction.id !== rtAuctionId) {
        reconnectRealtime(data.auction.id);
      }
      return true;
    }

    function scheduleRetryRefresh() {
      clearTimeout(retryTimer);
      if (closed || refreshFailures >= 8 || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
      var delay = Math.min(15000, 1200 * Math.pow(2, Math.min(4, refreshFailures - 1)));
      retryTimer = setTimeout(function () { refresh(true); }, delay);
    }

    async function refresh(force) {
      if (closed) return null;
      if (inFlightRefresh && !force) return inFlightRefresh;
      var seq = ++nextReqSeq;
      var epoch = authEpoch;
      var p = (async function () {
        try {
          var st = await api('/api/state' + querySuffix(), { method: 'GET' });
          refreshFailures = 0;
          clearTimeout(retryTimer);
          applyState(st, seq, epoch);
          if (onConn) onConn('live');
          return st;
        } catch (err) {
          refreshFailures++;
          if (onConn && !rtConnected) {
            onConn('reconnecting', err && err.message ? err.message : 'Server unreachable');
          }
          scheduleRetryRefresh();
          return null;
        } finally {
          if (inFlightRefresh === p) inFlightRefresh = null;
        }
      })();
      inFlightRefresh = p;
      return p;
    }

    function scheduleRealtimeRefresh(payload) {
      if (closed) return;
      if (payload && payload.new && payload.new.updated_at && Number(payload.new.updated_at) <= latestUpdatedAt) {
        return;
      }
      clearTimeout(rtDebounce);
      rtDebounce = setTimeout(function () { refresh(true); }, 70);
    }

    function closeSse() {
      if (es) {
        try { es.close(); } catch (_) {}
        es = null;
      }
    }

    function closeRealtimeChannel() {
      if (rtChannel && sbClient) {
        try { sbClient.removeChannel(rtChannel); } catch (_) {}
      }
      rtChannel = null;
      rtConnected = false;
    }

    function scheduleRealtimeReconnect(auctionId) {
      clearTimeout(rtRetryTimer);
      if (closed || rtRetries >= 8) return;
      var delay = Math.min(15000, 1500 * Math.pow(2, rtRetries));
      rtRetries++;
      rtRetryTimer = setTimeout(function () {
        reconnectRealtime(auctionId || rtAuctionId);
      }, delay);
    }

    async function ensureRealtime(auctionId) {
      if (closed || rtChannel || !auctionId) return;
      rtAuctionId = auctionId;
      try {
        var results = await Promise.all([loadSupabaseSdk(), getCachedConfig()]);
        var sdk = results[0];
        var cfg = results[1];
        if (closed || !sdk || !sdk.createClient || !cfg || !cfg.supabaseUrl || !cfg.supabasePublishableKey) {
          connectSseFallback();
          return;
        }
        if (!sbClient) {
          sbClient = sdk.createClient(cfg.supabaseUrl, cfg.supabasePublishableKey, {
            auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
          });
        }
        var aucFilter = 'auction_id=eq.' + auctionId;
        rtChannel = sbClient
          .channel('auction-live-' + auctionId.slice(-8) + '-' + Math.random().toString(36).slice(2, 6))
          .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'auctions', filter: 'id=eq.' + auctionId }, scheduleRealtimeRefresh)
          .on('postgres_changes', { event: '*', schema: 'public', table: 'auction_settings', filter: aucFilter }, scheduleRealtimeRefresh)
          .on('postgres_changes', { event: '*', schema: 'public', table: 'auction_sessions', filter: aucFilter }, scheduleRealtimeRefresh)
          .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'bids', filter: aucFilter }, scheduleRealtimeRefresh)
          .on('postgres_changes', { event: '*', schema: 'public', table: 'transactions', filter: aucFilter }, scheduleRealtimeRefresh)
          .on('postgres_changes', { event: '*', schema: 'public', table: 'teams', filter: aucFilter }, scheduleRealtimeRefresh)
          .on('postgres_changes', { event: '*', schema: 'public', table: 'players', filter: aucFilter }, scheduleRealtimeRefresh)
          .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'audit_logs', filter: aucFilter }, scheduleRealtimeRefresh)
          .subscribe(function (status) {
            if (closed) return;
            if (status === 'SUBSCRIBED') {
              rtConnected = true;
              rtRetries = 0;
              clearTimeout(rtRetryTimer);
              closeSse();
              if (onConn) onConn('live');
            } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
              rtConnected = false;
              closeRealtimeChannel();
              connectSseFallback();
              scheduleRealtimeReconnect(auctionId);
            }
          });
      } catch (_) {
        rtConnected = false;
        connectSseFallback();
        scheduleRealtimeReconnect(auctionId);
      }
    }

    function reconnectRealtime(auctionId) {
      closeRealtimeChannel();
      ensureRealtime(auctionId || rtAuctionId);
    }

    function connectSseFallback() {
      if (closed || rtConnected) return;
      if (es && es.readyState !== 2) return;
      closeSse();
      var sseEpoch = authEpoch;
      es = new EventSource('/api/events' + querySuffix());
      es.addEventListener('open', function () {
        if (onConn) onConn('live');
      });
      es.addEventListener('state', function (ev) {
        if (sseEpoch !== authEpoch) return;
        try {
          var parsed = JSON.parse(ev.data);
          applyState(parsed, null, sseEpoch);
          if (onConn) onConn('live');
        } catch (_) {}
      });
      es.addEventListener('error', function () {
        if (onConn && !rtConnected) onConn('reconnecting');
        if (es && es.readyState === 2) closeSse();
      });
    }

    function onOnline() {
      refreshFailures = 0;
      rtRetries = 0;
      refresh(true);
      if (!rtConnected) {
        reconnectRealtime(rtAuctionId);
        connectSseFallback();
      }
    }

    function onVisibility() {
      if (!document.hidden) {
        refresh(false);
        if (!rtConnected && rtAuctionId) reconnectRealtime(rtAuctionId);
      }
    }

    function onPageHide() {
      close();
    }

    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);

    // Single immediate initial state fetch (no competing duplicate SSE on startup)
    refresh(true);

    pollTimer = setInterval(function () {
      if (closed || rtConnected) return;
      if (!es || es.readyState === 2) {
        connectSseFallback();
      }
    }, 6000);

    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(rtDebounce);
      clearTimeout(retryTimer);
      clearTimeout(rtRetryTimer);
      clearInterval(pollTimer);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      closeSse();
      closeRealtimeChannel();
    }

    return {
      refresh: function () { return refresh(true); },
      noteState: function (st) {
        if (st && st.updatedAt && Number(st.updatedAt) > latestUpdatedAt) {
          latestUpdatedAt = Number(st.updatedAt);
        }
      },
      resetAuthAndRefresh: function () {
        authEpoch++;
        appliedSeq = nextReqSeq;
        inFlightRefresh = null;
        closeSse();
        return refresh(true).then(function (st) {
          if (!rtConnected && rtAuctionId) connectSseFallback();
          return st;
        });
      },
      reconnect: function () {
        authEpoch++;
        closeSse();
        reconnectRealtime(rtAuctionId);
      },
      getClockOffset: function () { return clockOffset; },
      close: close
    };
  }

  function computeDisplayRemaining(timer, clockOffset) {
    if (!timer) return { ms: 0, status: 'idle' };
    if (timer.status === 'running' && timer.startedAt != null) {
      var serverNow = Date.now() + (clockOffset || 0);
      var rem = Math.max(0, timer.remainingMs - (serverNow - timer.startedAt));
      return { ms: rem, status: rem === 0 ? 'expired' : 'running' };
    }
    return { ms: timer.remainingMs, status: timer.status };
  }

  function renderTimerHtml(timer, clockOffset) {
    var t = computeDisplayRemaining(timer, clockOffset);
    var sec = Math.max(0, Math.ceil((Number(t.ms) || 0) / 1000));
    var cls = 'timerbox' + (t.status === 'expired' ? ' expired' : (t.status === 'running' && sec <= 5 ? ' urgent' : ''));
    var label = t.status === 'running' ? 'LIVE' : t.status.toUpperCase();
    var key = sec + '|' + t.status;
    return '<div class="' + cls + '" data-timer-box data-timer-key="' + esc(key) + '">' +
      '<span>' + fmtTime(t.ms) + '</span>' +
      '<span class="chip ' + t.status + '">' + esc(label) + '</span>' +
      '</div>';
  }

  function updateTimerDom(timer, clockOffset) {
    var box = document.querySelector('[data-timer-box]');
    if (!box || !timer) return;
    var t = computeDisplayRemaining(timer, clockOffset);
    var sec = Math.max(0, Math.ceil((Number(t.ms) || 0) / 1000));
    var nextKey = sec + '|' + t.status;
    if (box.dataset.timerKey === nextKey) return;
    box.outerHTML = renderTimerHtml(timer, clockOffset);
  }

  function renderAvatar(name, imageUrl, colorIdx, large) {
    var cls = 'pavatar' + (large ? ' lg' : '');
    if (imageUrl) {
      return '<div class="' + cls + '"><img src="' + esc(imageUrl) + '" alt="' + esc(name) + '" loading="lazy" decoding="async"></div>';
    }
    return '<div class="' + cls + '" style="border-color:' + tcolor(colorIdx || 0) + '">' + esc(initials(name)) + '</div>';
  }

  function renderTeamAvatar(t) {
    if (t.logoUrl) {
      return '<span class="avatar"><img src="' + esc(t.logoUrl) + '" alt="' + esc(t.name) + '" loading="lazy" decoding="async"></span>';
    }
    return '<span class="avatar" style="background:' + tcolor(t.colorIndex) + '">' + esc(t.shortCode || initials(t.name)) + '</span>';
  }

  function renderAnalysisHtml(analysis, settings, options) {
    var a = analysis;
    if (!a) return '';
    var opts = options || {};
    var h = a.highlights || {};
    var kpis = '<div class="kpis">' +
      '<div class="kpi lead" style="border-left-color:' + (h.leader ? tcolor(h.leader.colorIndex) : 'var(--line)') + '">' +
        '<span class="hint">Projected Winner</span>' +
        '<div class="val">' + (h.leader ? esc(h.leader.teamName) : 'No sales yet') + '</div>' +
        '<span class="hint">' + (h.leader ? 'Overall ' + h.leader.overall + '/100 (' + h.leader.grade.label + ') · Avg rating ' + h.leader.avgRating.toFixed(1) : 'Sell players to rank teams') + '</span></div>' +
      '<div class="kpi"><span class="hint">Best Formation</span>' +
        '<div class="val">' + (h.bestFormation ? esc(h.bestFormation.teamName) : '—') + '</div>' +
        '<span class="hint">' + (h.bestFormation ? 'Formation ' + h.bestFormation.formationScore + '/100 · ' + h.bestFormation.squadCount + '/' + settings.maxSquad + ' players' : 'Waiting on squad picks') + '</span></div>' +
      '<div class="kpi"><span class="hint">Best Value / Top Bargain</span>' +
        '<div class="val">' + (h.topSteal ? esc(h.topSteal.name) : '—') + '</div>' +
        '<span class="hint">' + (h.topSteal ? esc(h.topSteal.teamName) + ' · #' + h.topSteal.rank + ' (' + h.topSteal.rating + ') for ' + fmt(h.topSteal.soldPrice, settings) : 'No sold players yet') + '</span></div>' +
      '<div class="kpi"><span class="hint">' + (h.topUnsold ? 'Top Ranked Unsold' : 'Avg Cost / Rating Pt') + '</span>' +
        '<div class="val">' + (h.topUnsold ? esc(h.topUnsold.name) : (a.avgCostPerRating ? fmt(Math.round(a.avgCostPerRating), settings) : '—')) + '</div>' +
        '<span class="hint">' + (h.topUnsold ? 'Rank #' + h.topUnsold.rank + ' (' + h.topUnsold.rating + '/100) went unsold' : (a.soldCount + ' sold players')) + '</span></div>' +
      '</div>';

    var standRows = a.teamRows.map(function (r) {
      var gapText = r.gaps.length ? r.gaps.join(', ') : 'Balanced squad';
      var gapCls = r.gaps.length ? (r.squadCount ? 'warn' : '') : 'good';
      return '<tr>' +
        '<td class="num" data-value="' + (r.place || 999) + '">' + (r.place ? '#' + r.place : '—') + '</td>' +
        '<td><span class="dot" style="margin-right:6px;background:' + tcolor(r.colorIndex) + '"></span>' + esc(r.teamName) + '</td>' +
        '<td class="num" data-value="' + r.overall + '"><b>' + r.overall + '</b>/100</td>' +
        '<td><span class="chip ' + r.grade.cls + '">' + r.grade.label + '</span></td>' +
        '<td class="num" data-value="' + r.qualityScore + '">' + r.qualityScore + (r.squadCount ? ' <span class="hint">(' + r.avgRating.toFixed(1) + ' avg)</span>' : '') + '</td>' +
        '<td class="num" data-value="' + r.formationScore + '">' + r.formationScore + '</td>' +
        '<td class="num" data-value="' + r.valueScore + '">' + r.valueScore + '</td>' +
        '<td class="num" data-value="' + r.squadCount + '">' + r.squadCount + '/' + settings.maxSquad + '</td>' +
        '<td><span class="chip ' + gapCls + '">' + esc(gapText) + '</span></td></tr>';
    }).join('');

    var teamCards = '<div class="teams">' + a.teamRows.map(function (r) {
      var roleBadges = a.roles.map(function (role) {
        var got = r.roleCounts[role] || 0;
        var req = a.targets[role] || 0;
        var cls = req > 0 ? (got >= req ? 'good' : 'warn') : '';
        return '<span class="chip ' + cls + '">' + esc(role) + ' ' + got + (req ? '/' + req : '') + '</span>';
      }).join('');
      return '<div class="tcard" style="border-top-color:' + tcolor(r.colorIndex) + '">' +
        '<div class="row between"><h3>' + (r.place ? '#' + r.place + ' ' : '') + esc(r.teamName) + '</h3>' +
          '<span class="chip ' + r.grade.cls + '">' + r.overall + '/100 · ' + r.grade.label + '</span></div>' +
        '<div class="subbars">' +
          '<div class="subbar-row"><div class="top"><span>Player Ranking (40%)</span><b>' + r.qualityScore + '</b></div><div class="bar"><i style="width:' + r.qualityScore + '%"></i></div></div>' +
          '<div class="subbar-row"><div class="top"><span>Team Formation (35%)</span><b>' + r.formationScore + '</b></div><div class="bar"><i style="width:' + r.formationScore + '%"></i></div></div>' +
          '<div class="subbar-row"><div class="top"><span>Purse Value (25%)</span><b>' + r.valueScore + '</b></div><div class="bar"><i style="width:' + r.valueScore + '%"></i></div></div>' +
        '</div>' +
        '<div class="rolechips">' + roleBadges + '</div>' +
        '<div class="row between"><span class="hint">' + (r.gaps.length ? esc(r.gaps.join(' · ')) : 'Balanced formation') + '</span><span class="hint">Left: ' + fmt(r.remainingPurse, settings) + '</span></div>' +
      '</div>';
    }).join('') + '</div>';

    var playerSection = '';
    if (!opts.hidePlayerRankings && Array.isArray(a.playerRows)) {
      var pRows = a.playerRows.map(function (r) {
        var valTxt = r.valueRatio != null ? r.valueRatio.toFixed(2) + 'x' : '—';
        var valCls = r.valueRatio != null ? (r.valueRatio >= 1.15 ? 'good' : (r.valueRatio < 0.85 ? 'warn' : '')) : '';
        return '<tr>' +
          '<td class="num" data-value="' + r.rank + '">#' + r.rank + '</td>' +
          '<td>' + esc(r.name) + '</td>' +
          '<td>' + esc(r.role || '—') + '</td>' +
          '<td class="num" data-value="' + r.rating + '">' + r.rating + '</td>' +
          '<td class="num" data-value="' + r.basePrice + '">' + fmt(r.basePrice, settings) + '</td>' +
          '<td><span class="chip ' + r.status + '">' + r.status + '</span></td>' +
          '<td>' + esc(r.teamName || '') + '</td>' +
          '<td class="num" data-value="' + (r.status === 'sold' ? r.soldPrice : -1) + '">' + (r.status === 'sold' ? fmt(r.soldPrice, settings) : '—') + '</td>' +
          '<td class="num" data-value="' + (r.valueRatio != null ? r.valueRatio : -1) + '">' + (r.valueRatio != null ? '<span class="chip ' + valCls + '">' + valTxt + '</span>' : '—') + '</td></tr>';
      }).join('');
      playerSection = '<div class="panel"><div class="row between"><h2>Player Rankings & Value</h2><span class="hint">Value compares rating/price against auction average</span></div>' +
        '<div class="sr-only" role="status" id="rankings-table-status"></div>' +
        '<div class="tablewrap" tabindex="0" role="region" aria-labelledby="rankings-table-cap"><table id="rankings-table"><caption id="rankings-table-cap" class="sr-only">Player rankings and value</caption><thead><tr>' +
        sortBtn('rankings-table', 'Rank', 'number', true) + sortBtn('rankings-table', 'Player', 'text', false) + sortBtn('rankings-table', 'Role', 'text', false) +
        sortBtn('rankings-table', 'Rating', 'number', true) + sortBtn('rankings-table', 'Base', 'number', true) + sortBtn('rankings-table', 'Status', 'text', false) +
        sortBtn('rankings-table', 'Team', 'text', false) + sortBtn('rankings-table', 'Sold for', 'number', true) + sortBtn('rankings-table', 'Value', 'number', true) +
        '</tr></thead><tbody>' + pRows + '</tbody></table></div></div>';
    }

    return kpis +
      '<div class="panel"><div class="row between"><h2>Team Standings</h2><span class="hint">40% Player Ranking + 35% Formation + 25% Value</span></div>' +
        '<div class="sr-only" role="status" id="standings-table-status"></div>' +
        '<div class="tablewrap" tabindex="0" role="region" aria-labelledby="standings-table-cap"><table id="standings-table"><caption id="standings-table-cap" class="sr-only">Team standings</caption><thead><tr>' +
        sortBtn('standings-table', 'Rank', 'number', true) + sortBtn('standings-table', 'Team', 'text', false) + sortBtn('standings-table', 'Overall', 'number', true) +
        sortBtn('standings-table', 'Grade', 'text', false) + sortBtn('standings-table', 'Quality', 'number', true) + sortBtn('standings-table', 'Formation', 'number', true) +
        sortBtn('standings-table', 'Value', 'number', true) + sortBtn('standings-table', 'Squad', 'number', true) + '<th scope="col">Formation notes</th>' +
        '</tr></thead><tbody>' + standRows + '</tbody></table></div>' +
        (opts.csvButton ? '<div class="row"><button type="button" class="btn" data-action="analysis-csv">Copy analysis as CSV</button></div>' : '') +
        (opts.csvText ? '<label class="f">Analysis CSV<textarea id="acsvbox" readonly>' + esc(opts.csvText) + '</textarea></label>' : '') +
      '</div>' +
      teamCards +
      playerSection;
  }

  function csvCell(v) {
    var s = String(v == null ? '' : v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  window.PAD = {
    tcolor: tcolor,
    esc: esc,
    fmt: fmt,
    fmtTime: fmtTime,
    initials: initials,
    csvCell: csvCell,
    toast: toast,
    api: api,
    skeletonHtml: skeletonHtml,
    safeRender: safeRender,
    installGlobalErrorHandlers: installGlobalErrorHandlers,
    initDialogFallback: initDialogFallback,
    sortBtn: sortBtn,
    bindSortableTables: bindSortableTables,
    createRealtimeSync: createRealtimeSync,
    computeDisplayRemaining: computeDisplayRemaining,
    renderTimerHtml: renderTimerHtml,
    updateTimerDom: updateTimerDom,
    renderAvatar: renderAvatar,
    renderTeamAvatar: renderTeamAvatar,
    renderAnalysisHtml: renderAnalysisHtml
  };
})();
