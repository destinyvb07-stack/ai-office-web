/* AI 비서실 대시보드 (GitHub Pages, 정적)
 * - 로그인: Google ID 토큰 → 중계 서버 세션 토큰(24h) → sessionStorage 에만 저장
 * - 비서실 지시: 대상 선택 → 1회 질문, 25초 폴링, 화면에 띄우면 즉시 ack
 * - 에이전트 채팅방: 28초마다 피드 동기화, 3인 말풍선 + 회의 배지
 * - 프론트엔드에는 비밀값 없음 (config.js 의 공개 값 2개만)
 */
(function () {
  "use strict";

  var CFG = window.AI_OFFICE_CONFIG || {};
  var RELAY = String(CFG.relayBaseUrl || "").replace(/\/+$/, "");
  var CLIENT_ID = String(CFG.googleClientId || "");

  var KEY_SESSION = "ai-office.session";
  var KEY_MODE = "ai-office.mode";
  var KEY_TURNS = "ai-office.turns";
  var KEY_MEMO = "ai-office.memo-ids";

  var ROOM_POLL_MS = 28000;
  var MEMO_POLL_MS = 25000;
  var HEADER_RE = /^\[자동 회의\s+(\d+)\s*\/\s*(\d+)\]\s*주제\s*:\s*([^\n]*)/;

  var SPEAKERS = {
    pickle: { key: "pickle", name: "피클AI", avatar: "🥒" },
    muse: { key: "muse", name: "메타 뮤즈", avatar: "🎼" }
  };

  var state = {
    token: sessionStorage.getItem(KEY_SESSION) || "",
    email: "",
    tab: "memo",
    items: [],
    memoIds: readJson(KEY_MEMO, []),
    mode: sessionStorage.getItem(KEY_MODE) === "meeting" ? "meeting" : "single",
    turns: normaliseTurns(sessionStorage.getItem(KEY_TURNS)),
    cleared: false,
    ackInFlight: {},
    timer: null,
    sending: false
  };

  /* ------------------------------------------------------------- helpers */
  function $(id) {
    return document.getElementById(id);
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function readJson(key, fallback) {
    try {
      var raw = sessionStorage.getItem(key);
      if (!raw) return fallback;
      var parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : fallback;
    } catch (err) {
      return fallback;
    }
  }

  function normaliseTurns(value) {
    var turns = Number(value);
    return turns === 6 || turns === 8 ? turns : 4; // 기본 4턴
  }

  function timeLabel(iso) {
    if (!iso) return "";
    var date = new Date(iso);
    if (isNaN(date.getTime())) return "";
    try {
      return date.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });
    } catch (err) {
      return "";
    }
  }

  var toastTimer = null;
  function toast(message) {
    var node = $("toast");
    node.textContent = message;
    node.classList.remove("hidden");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      node.classList.add("hidden");
    }, 3200);
  }

  function speakerOf(source) {
    return source === "pickle" ? SPEAKERS.pickle : SPEAKERS.muse;
  }

  function parseHeader(message) {
    var match = HEADER_RE.exec(message || "");
    if (!match) return null;
    return { turn: Number(match[1]), total: Number(match[2]), topic: match[3].trim() };
  }

  /* ---------------------------------------------------------------- api */
  var sessionLost = false;

  function api(path, options) {
    options = options || {};
    var headers = {};
    if (state.token) headers.Authorization = "Bearer " + state.token;
    if (options.body !== undefined) headers["Content-Type"] = "application/json";

    return fetch(RELAY + path, {
      method: options.method || "GET",
      headers: headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    }).then(
      function (response) {
        if (response.status === 401) {
          handleSessionLost();
          throw new Error("세션이 만료됐어요. 다시 로그인해 주세요.");
        }
        return response.text().then(function (text) {
          var data = {};
          if (text) {
            try {
              data = JSON.parse(text);
            } catch (err) {
              data = {};
            }
          }
          if (!response.ok) {
            var detail = data && data.detail;
            var message = typeof detail === "string" ? detail : "요청이 거부됐어요 (HTTP " + response.status + ")";
            if (response.status === 429) message = "요청이 너무 많아요. 잠시 뒤 다시 시도해 주세요.";
            if (response.status === 403) message = "허용된 계정이 아니에요. ALLOWED_EMAILS 를 확인해 주세요.";
            throw new Error(message);
          }
          return data;
        });
      },
      function () {
        throw new Error("중계 서버에 닿지 못했어요. 주소와 네트워크를 확인해 주세요.");
      }
    );
  }

  function handleSessionLost() {
    if (sessionLost) return;
    sessionLost = true;
    stopPolling();
    state.items = [];
    sessionStorage.removeItem(KEY_SESSION);
    state.token = "";
    showLogin("세션이 끝났어요. 다시 로그인해 주세요.");
    setTimeout(function () {
      sessionLost = false;
    }, 500);
  }

  /* --------------------------------------------------------------- login */
  function showLogin(message) {
    $("app-view").classList.add("hidden");
    $("login-view").classList.remove("hidden");
    if (message) $("login-status").textContent = message;
  }

  function showApp(email) {
    state.email = email || "";
    $("user-email").textContent = state.email;
    $("login-view").classList.add("hidden");
    $("app-view").classList.remove("hidden");
    renderMemo();
    renderRoom();
    restartPolling();
    syncFeed(true);
  }

  function waitForGoogle(attempt) {
    attempt = attempt || 0;
    if (window.google && window.google.accounts && window.google.accounts.id) {
      return Promise.resolve();
    }
    if (attempt > 60) return Promise.reject(new Error("google script blocked"));
    return new Promise(function (resolve) {
      setTimeout(resolve, 200);
    }).then(function () {
      return waitForGoogle(attempt + 1);
    });
  }

  function initGoogle() {
    if (!CLIENT_ID || CLIENT_ID.indexOf("REPLACE_WITH") === 0) {
      $("login-status").textContent = "config.js 의 googleClientId 를 먼저 채워 주세요.";
      return;
    }
    waitForGoogle()
      .then(function () {
        window.google.accounts.id.initialize({
          client_id: CLIENT_ID,
          callback: onGoogleCredential,
          auto_select: false,
          ux_mode: "popup",
          locale: "ko"
        });
        window.google.accounts.id.renderButton($("gsi-button"), {
          type: "standard",
          theme: "outline",
          size: "large",
          text: "signin_with",
          shape: "pill",
          locale: "ko",
          width: 280
        });
      })
      .catch(function () {
        $("login-status").textContent =
          "Google 로그인 스크립트를 불러오지 못했어요. 광고 차단을 끄고 새로고침해 주세요.";
      });
  }

  function onGoogleCredential(response) {
    if (!response || !response.credential) return;
    $("login-status").textContent = "확인 중…";
    fetch(RELAY + "/api/auth/google", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id_token: response.credential })
    })
      .then(function (res) {
        return res.text().then(function (text) {
          var data = {};
          try {
            data = text ? JSON.parse(text) : {};
          } catch (err) {
            data = {};
          }
          if (!res.ok) {
            if (res.status === 403) throw new Error("허용되지 않은 계정이에요. ALLOWED_EMAILS 를 확인해 주세요.");
            throw new Error("로그인에 실패했어요. (HTTP " + res.status + ")");
          }
          return data;
        });
      })
      .then(function (data) {
        if (!data.token) throw new Error("세션 토큰을 받지 못했어요.");
        state.token = data.token;
        sessionStorage.setItem(KEY_SESSION, data.token);
        $("login-status").textContent = "Google 계정으로 들어가면 24시간 동안 사용할 수 있어요.";
        showApp(data.email);
      })
      .catch(function (err) {
        $("login-status").textContent = err.message || "로그인에 실패했어요.";
      });
  }

  function logout(message) {
    stopPolling();
    state.token = "";
    state.items = [];
    state.memoIds = [];
    sessionStorage.removeItem(KEY_SESSION);
    sessionStorage.removeItem(KEY_MEMO);
    try {
      if (window.google && window.google.accounts && window.google.accounts.id) {
        window.google.accounts.id.disableAutoSelect();
      }
    } catch (err) {
      /* noop */
    }
    $("user-email").textContent = "";
    showLogin(message || "로그아웃했어요.");
  }

  /* ------------------------------------------------------------- polling */
  function stopPolling() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
  }

  function restartPolling() {
    stopPolling();
    if (!state.token) return;
    var interval = state.tab === "room" ? ROOM_POLL_MS : MEMO_POLL_MS;
    state.timer = setInterval(function () {
      syncFeed(true);
    }, interval);
  }

  function syncFeed(silent) {
    if (!state.token) return Promise.resolve();
    return api("/api/agent-chat/feed?limit=100")
      .then(function (data) {
        state.items = Array.isArray(data.items) ? data.items : [];
        if (state.tab === "room") renderRoom();
        else renderMemo();
      })
      .catch(function (err) {
        if (!silent) toast(err.message || "동기화에 실패했어요.");
        else if (state.tab === "room") $("room-status").textContent = err.message || "연결을 확인해 주세요.";
      });
  }

  function ackDisplayed(items) {
    var ids = [];
    items.forEach(function (item) {
      if (item.status === "done" && !item.acked && !state.ackInFlight[item.id]) {
        state.ackInFlight[item.id] = true;
        ids.push(item.id);
      }
    });
    if (!ids.length) return;
    api("/api/muse-chat/ack", { method: "POST", body: { ids: ids } })
      .then(function () {
        items.forEach(function (item) {
          if (ids.indexOf(item.id) !== -1) item.acked = true;
        });
      })
      .catch(function () {
        ids.forEach(function (id) {
          delete state.ackInFlight[id];
        });
      });
  }

  /* ---------------------------------------------------------------- tabs */
  function setTab(name) {
    state.tab = name;
    ["memo", "room"].forEach(function (tab) {
      var isActive = tab === name;
      $("tab-btn-" + tab).classList.toggle("is-active", isActive);
      $("tab-btn-" + tab).setAttribute("aria-selected", isActive ? "true" : "false");
      $("tab-" + tab).classList.toggle("hidden", !isActive);
    });
    restartPolling();
    if (name === "room") {
      renderRoom();
      scrollChatBottom();
    } else {
      renderMemo();
    }
    syncFeed(true);
  }

  /* ------------------------------------------------------------ memo tab */
  function memoItems() {
    return state.items.filter(function (item) {
      return state.memoIds.indexOf(item.id) !== -1;
    });
  }

  function renderMemo() {
    var list = $("memo-list");
    if (!list) return;
    list.textContent = "";
    var items = memoItems().slice().reverse();
    if (!items.length) {
      list.appendChild(
        el("div", "empty", "아직 보낸 지시가 없어요. 대상을 고르고 한 번만 물어보세요.")
      );
      return;
    }
    var acked = [];
    items.forEach(function (item) {
      list.appendChild(memoCard(item));
      if (item.status === "done") acked.push(item);
    });
    // 화면에 띄우는 즉시 ack
    ackDisplayed(acked);
  }

  function memoCard(item) {
    var card = el("div", "memo-card");
    var head = el("div", "memo-head");

    var target = speakerOf(item.source);
    head.appendChild(el("span", "chip " + target.key, target.avatar + " " + target.name));
    head.appendChild(
      el("span", "chip " + (item.status === "done" ? "done" : "pending"), item.status === "done" ? "답변 도착" : "답변 대기")
    );
    head.appendChild(el("span", "time", timeLabel(item.created_at)));
    card.appendChild(head);

    var header = parseHeader(item.message);
    var question = header ? header.topic : item.message;
    card.appendChild(el("p", "memo-q", question || "(빈 메시지)"));

    if (item.reply) {
      var answer = el("p", "memo-a", item.reply);
      answer.setAttribute("aria-label", "답변");
      card.appendChild(answer);
    } else {
      card.appendChild(el("p", "hint", "25초마다 답변을 확인하고 있어요."));
    }
    return card;
  }

  function sendMemo(event) {
    event.preventDefault();
    if (state.sending) return;
    var input = $("memo-input");
    var text = (input.value || "").trim();
    if (!text) {
      input.focus();
      return;
    }
    var target = $("target").value === "muse" ? "muse" : "pickle";
    var source = target === "muse" ? "web" : "pickle";
    var button = $("memo-send");
    state.sending = true;
    button.disabled = true;

    api("/api/muse-chat/send", {
      method: "POST",
      body: { message: text, source: source, meeting_turns: 1 }
    })
      .then(function (data) {
        if (data && data.item && data.item.id) {
          state.memoIds.push(data.item.id);
          if (state.memoIds.length > 50) state.memoIds = state.memoIds.slice(-50);
          sessionStorage.setItem(KEY_MEMO, JSON.stringify(state.memoIds));
        }
        input.value = "";
        toast(target === "muse" ? "메타 뮤즈에게 보냈어요" : "피클AI에게 보냈어요");
        return syncFeed(true);
      })
      .catch(function (err) {
        toast(err.message || "보내지 못했어요.");
      })
      .then(function () {
        state.sending = false;
        button.disabled = false;
      });
  }

  /* ------------------------------------------------------------ room tab */
  function scrollChatBottom() {
    var chat = $("chat");
    if (chat) chat.scrollTop = chat.scrollHeight;
  }

  function turnBadge(item) {
    if (!item || Number(item.max_turns) <= 1) return null;
    return el("span", "turn-badge", "회의 " + item.turn_index + "/" + item.max_turns);
  }

  function appendMessage(chat, options) {
    var row = el("div", "msg " + options.cls + (options.side === "right" ? " right" : ""));
    var avatar = el("div", "avatar", options.avatar);
    avatar.setAttribute("aria-hidden", "true");

    var wrap = el("div", "bubble-wrap");
    var name = el("div", "name", options.name);
    var badge = options.badge;
    if (badge) name.appendChild(badge);
    wrap.appendChild(name);
    wrap.appendChild(el("div", "bubble", options.text));
    if (options.time) wrap.appendChild(el("div", "stamp", timeLabel(options.time)));

    row.appendChild(avatar);
    row.appendChild(wrap);
    chat.appendChild(row);
    return row;
  }

  function appendRelay(chat, item) {
    var target = speakerOf(item.source);
    var statusText = item.status === "pending" ? "전달 중" : "전달됨";
    var badge = el(
      "div",
      "relay" + (item.status === "pending" ? " is-pending" : ""),
      "🤝 회의 " + item.turn_index + "/" + item.max_turns + " · " + target.name + "에게 " + statusText
    );
    badge.title = item.message || "";
    chat.appendChild(badge);
  }

  function appendTyping(chat, source) {
    var target = speakerOf(source);
    var row = el("div", "msg " + target.key);
    var avatar = el("div", "avatar", target.avatar);
    avatar.setAttribute("aria-hidden", "true");
    var wrap = el("div", "bubble-wrap");
    wrap.appendChild(el("div", "name", target.name));
    var typing = el("div", "typing");
    typing.appendChild(el("i"));
    typing.appendChild(el("i"));
    typing.appendChild(el("i"));
    typing.appendChild(el("span", "", "답변 작성 중"));
    wrap.appendChild(typing);
    row.appendChild(avatar);
    row.appendChild(wrap);
    chat.appendChild(row);
  }

  function renderRoom() {
    var chat = $("chat");
    if (!chat) return;
    var distance = chat.scrollHeight - chat.scrollTop - chat.clientHeight;
    var nearBottom = distance < 90;
    chat.textContent = "";

    if (state.cleared) {
      chat.appendChild(
        el("div", "empty", "화면만 정리했어요. 서버 기록은 그대로 있어요. ‘되돌리기’로 다시 볼 수 있어요.")
      );
    } else if (!state.items.length) {
      chat.appendChild(
        el("div", "empty", "아직 대화가 없어요. 1회 질문을 보내거나 🤝 자동 회의를 켜 보세요.")
      );
    } else {
      var acked = [];
      state.items.forEach(function (item) {
        var isFirstTurn = Number(item.turn_index) <= 1;
        if (isFirstTurn) {
          var header = parseHeader(item.message);
          appendMessage(chat, {
            side: "right",
            cls: "me",
            name: "나",
            avatar: "🙋",
            text: header ? header.topic : item.message,
            badge: turnBadge(item),
            time: item.created_at
          });
        } else {
          appendRelay(chat, item);
        }

        if (item.reply) {
          var who = speakerOf(item.source);
          appendMessage(chat, {
            side: "left",
            cls: who.key,
            name: who.name,
            avatar: who.avatar,
            text: item.reply,
            badge: turnBadge(item),
            time: item.replied_at
          });
        }
        if (item.status === "done") acked.push(item);
      });
      ackDisplayed(acked);

      var last = state.items[state.items.length - 1];
      if (last && last.status === "pending" && !state.cleared) {
        appendTyping(chat, last.source);
      }
    }

    if (nearBottom) scrollChatBottom();
    updateRoomStatus();
  }

  function updateRoomStatus() {
    var status = $("room-status");
    if (!status) return;
    var pending = state.items.filter(function (item) {
      return item.status === "pending";
    });
    if (pending.length) {
      var names = [];
      pending.forEach(function (item) {
        var name = speakerOf(item.source).name;
        if (names.indexOf(name) === -1) names.push(name);
      });
      status.textContent = "⏳ 다음 답변을 기다려요 · " + names.join(", ");
    } else if (state.items.length) {
      status.textContent = "✅ 모든 답변이 도착했어요.";
    } else {
      status.textContent = "아직 대화가 없어요.";
    }
  }

  function composerHint() {
    if (state.mode === "meeting") {
      return (
        "🤝 " + state.turns + "턴 자동 회의 · 메타 뮤즈 → 피클AI → 메타 뮤즈 … 순서로 이어져요. " +
        "중간 답변은 가운데 배지로 접혀요."
      );
    }
    return "💬 1회 질문은 메타 뮤즈가 답해요. 피클AI에게 지시하려면 ‘비서실 지시’ 탭에서 대상을 고르세요.";
  }

  function applyComposer() {
    $("mode-single").classList.toggle("is-active", state.mode === "single");
    $("mode-meeting").classList.toggle("is-active", state.mode === "meeting");
    $("turn-pills").classList.toggle("hidden", state.mode !== "meeting");
    Array.prototype.forEach.call(document.querySelectorAll(".pill"), function (pill) {
      pill.classList.toggle("is-active", Number(pill.dataset.turns) === state.turns);
    });
    var input = $("chat-input");
    input.placeholder =
      state.mode === "meeting"
        ? state.turns + "턴 회의 주제를 적어 주세요 (예: 블로그 확장 전략)"
        : "메타 뮤즈에게 한 번만 물어보기";
    $("composer-hint").textContent = composerHint();
  }

  function setMode(mode) {
    state.mode = mode === "meeting" ? "meeting" : "single";
    sessionStorage.setItem(KEY_MODE, state.mode);
    applyComposer();
  }

  function setTurns(turns) {
    state.turns = normaliseTurns(turns);
    sessionStorage.setItem(KEY_TURNS, String(state.turns));
    applyComposer();
  }

  function sendRoom(event) {
    if (event) event.preventDefault();
    if (state.sending) return;
    var input = $("chat-input");
    var text = (input.value || "").trim();
    if (!text) {
      input.focus();
      return;
    }
    var meeting = state.mode === "meeting";
    var body = meeting
      ? { message: text, meeting_turns: state.turns }
      : { message: text, source: "web", meeting_turns: 1 };

    state.sending = true;
    $("chat-send").disabled = true;

    api("/api/muse-chat/send", { method: "POST", body: body })
      .then(function () {
        input.value = "";
        input.style.height = "";
        state.cleared = false;
        $("room-undo").disabled = true;
        toast(meeting ? state.turns + "턴 회의를 시작했어요" : "메타 뮤즈에게 보냈어요");
        return syncFeed(true).then(scrollChatBottom);
      })
      .catch(function (err) {
        toast(err.message || "보내지 못했어요.");
      })
      .then(function () {
        state.sending = false;
        $("chat-send").disabled = false;
      });
  }

  /* --------------------------------------------------------------- boot */
  function autoGrow() {
    var input = $("chat-input");
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, window.innerHeight * 0.38) + "px";
  }

  function bind() {
    $("logout").addEventListener("click", function () {
      logout("로그아웃했어요.");
    });
    $("tab-btn-memo").addEventListener("click", function () {
      setTab("memo");
    });
    $("tab-btn-room").addEventListener("click", function () {
      setTab("room");
    });
    $("memo-form").addEventListener("submit", sendMemo);
    $("chat-form").addEventListener("submit", sendRoom);

    $("mode-single").addEventListener("click", function () {
      setMode("single");
    });
    $("mode-meeting").addEventListener("click", function () {
      setMode("meeting");
    });
    Array.prototype.forEach.call(document.querySelectorAll(".pill"), function (pill) {
      pill.addEventListener("click", function () {
        setTurns(pill.dataset.turns);
      });
    });

    $("room-clear").addEventListener("click", function () {
      state.cleared = true;
      $("room-undo").disabled = false;
      renderRoom();
    });
    $("room-undo").addEventListener("click", function () {
      state.cleared = false;
      $("room-undo").disabled = true;
      renderRoom();
      scrollChatBottom();
    });

    var input = $("chat-input");
    input.addEventListener("input", autoGrow);
    input.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        sendRoom();
      }
    });

    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible" && state.token) syncFeed(true);
    });
  }

  function boot() {
    bind();
    applyComposer();
    if (!RELAY) {
      showLogin("config.js 의 relayBaseUrl 을 먼저 채워 주세요.");
      return;
    }
    initGoogle();
    if (!state.token) {
      showLogin();
      return;
    }
    api("/api/auth/me")
      .then(function (me) {
        showApp(me && me.email ? me.email : "");
      })
      .catch(function (err) {
        showLogin(err.message || "세션이 만료됐어요. 다시 로그인해 주세요.");
      });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
