// WeduBoard iPad 壳适配层。
// 构建 iOS 包时由 scripts/prepare.mjs 注入到 index.html 最前面，先于应用模块执行。
// 职责（见 openspec/changes/add-ipad-build/design.md 决策 3）：
// 1. 就绪门：等内嵌后端 serverReady（15 秒超时降级），期间应用不挂载；
// 2. fetch 包装：只拦截 /api 请求——未就绪时短路成离线错误（不发请求，避免把壳页面
//    当接口响应解析），就绪后改写到内嵌后端并附加一次性令牌；
// 3. shareFile：导出文件交给系统分享面板（WeduBoardPad 插件，任务 3.2 接入）；
// 4. resume：回到前台时派发 online 事件，复用存储层的补发队列（任务 3.2 接入插件后生效）。
// 令牌与端口只保存在本闭包，不挂到 window（与桌面版 preload 同一约定）。
(function () {
  'use strict';
  if (typeof window === 'undefined' || window.weduboardShell) return;

  var cap = null;
  try {
    cap = typeof window.Capacitor === 'object' ? window.Capacitor : null;
  } catch (e) {
    cap = null;
  }

  var state = { ready: false, degraded: false, message: '', port: 0, token: '' };
  var waiters = [];

  function settle() {
    var result = { degraded: state.degraded, message: state.message };
    var list = waiters.slice();
    waiters.length = 0;
    for (var i = 0; i < list.length; i++) {
      try {
        list[i](result);
      } catch (e) {
        /* 单个等待者失败不影响其余 */
      }
    }
  }

  // --- 1. 就绪门 ---
  function onNodeMessage(event) {
    var name = event && event.eventName;
    var payload = (event && event.args && event.args[0]) || {};
    if (name === 'serverReady' && payload.port) {
      state.ready = true;
      state.port = Number(payload.port) || 0;
      state.token = String(payload.token || '');
      settle();
    } else if (name === 'serverError' && !state.ready) {
      state.degraded = true;
      state.message = String(payload.message || '');
      settle();
    }
  }
  function attachNodeListener() {
    if (!cap || typeof cap.addListener !== 'function') return false;
    try {
      cap.addListener('Nodejs', 'message', onNodeMessage);
      return true;
    } catch (e) {
      return false;
    }
  }
  attachNodeListener();
  try {
    if (cap && typeof cap.addListener === 'function') cap.addListener('Nodejs', 'ready', attachNodeListener);
  } catch (e) {
    /* bridge 不可用：15 秒后降级 */
  }
  setTimeout(function () {
    if (!state.ready && !state.degraded) {
      state.degraded = true;
      state.message = '';
      settle();
    }
  }, 15000);

  // --- 2. fetch 包装 ---
  function gateError() {
    var err = new Error(state.message || '本地服务未能启动');
    err.name = 'OfflineGateError';
    err.offlineNote = '本地服务未能启动，改动暂存本机，请重新打开应用';
    return err;
  }

  var originalFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;

  function isApiRequest(input) {
    if (typeof input === 'string' || input instanceof String) {
      return String(input).indexOf('/api/') === 0;
    }
    if (input && typeof input.url === 'string') {
      try {
        var u = new URL(input.url, window.location.href);
        return u.origin === window.location.origin && u.pathname.indexOf('/api/') === 0;
      } catch (e) {
        return false;
      }
    }
    return false;
  }

  function backendUrl(input) {
    var suffix;
    if (typeof input === 'string' || input instanceof String) {
      suffix = String(input);
    } else {
      var u = new URL(input.url, window.location.href);
      suffix = u.pathname + u.search + u.hash;
    }
    return 'http://127.0.0.1:' + state.port + suffix;
  }

  function withToken(init) {
    var next = init ? Object.assign({}, init) : {};
    var headers = next.headers;
    if (headers && typeof Headers === 'function' && headers instanceof Headers) {
      try {
        headers.set('X-Desktop-Token', state.token);
        next.headers = headers;
        return next;
      } catch (e) {
        /* 不可变的 Headers：下面整体替换 */
      }
    }
    if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
      next.headers = Object.assign({}, headers, { 'X-Desktop-Token': state.token });
    } else if (Array.isArray(headers)) {
      next.headers = headers.concat([['X-Desktop-Token', state.token]]);
    } else {
      next.headers = { 'X-Desktop-Token': state.token };
    }
    return next;
  }

  if (originalFetch) {
    window.fetch = function (input, init) {
      if (!isApiRequest(input)) return originalFetch(input, init);
      if (!state.ready) return Promise.reject(gateError());
      var url = backendUrl(input);
      var reqInit = withToken(init);
      // input 为 Request 对象时改写 URL 重建（本应用统一用 fetch(url, init)，此为兜底）
      if (input && typeof input === 'object' && typeof input.url === 'string') {
        try {
          input = new Request(url, input);
          reqInit = init && init.headers ? withToken(init) : undefined;
          return originalFetch(input, reqInit);
        } catch (e) {
          return Promise.reject(gateError());
        }
      }
      return originalFetch(url, reqInit);
    };
  }

  // --- 3. shareFile：Blob → base64 → WeduBoardPad.share（系统分享面板） ---
  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var s = String(reader.result || '');
        var idx = s.indexOf(',');
        resolve(idx >= 0 ? s.slice(idx + 1) : s);
      };
      reader.onerror = function () {
        reject(reader.error || new Error('读取导出内容失败'));
      };
      reader.readAsDataURL(blob);
    });
  }

  // --- 4. 回到前台：派发 online 事件，复用存储层的补发队列（storage.ts 已监听 online） ---
  try {
    if (cap && typeof cap.addListener === 'function') {
      cap.addListener('WeduBoardPad', 'resume', function () {
        try {
          window.dispatchEvent(new Event('online'));
        } catch (e) {
          /* 事件不可用时忽略 */
        }
      });
    }
  } catch (e) {
    /* 插件未就绪：等下次回到前台 */
  }

  window.weduboardShell = {
    isShell: true,
    /** 应用挂载前等待外壳就绪；degraded=true 表示 15 秒内未拿到后端地址，按离线降级。 */
    whenReady: function () {
      if (state.ready || state.degraded) {
        return Promise.resolve({ degraded: state.degraded, message: state.message });
      }
      return new Promise(function (resolve) {
        waiters.push(resolve);
      });
    },
    /** 导出文件：把 Blob 交给系统分享面板；取消时 completed=false，不视为错误。 */
    shareFile: function (blob, name) {
      if (!cap || typeof cap.nativePromise !== 'function') {
        return Promise.reject(new Error('分享面板不可用'));
      }
      return blobToBase64(blob)
        .then(function (base64) {
          return cap.nativePromise('WeduBoardPad', 'share', {
            name: name,
            mimeType: (blob && blob.type) || 'application/octet-stream',
            base64: base64,
          });
        })
        .then(function (result) {
          return { completed: Boolean(result && result.completed) };
        });
    },
  };
})();
