// Background service worker

let currentImproveJob = null;

// Toggle panel
chrome.action.onClicked.addListener(async (tab) => {
  try {
    await chrome.tabs.sendMessage(tab.id, { action: "togglePanel" });
  } catch (e) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["content.js"]
      });
      await chrome.scripting.insertCSS({
        target: { tabId: tab.id },
        files: ["panel.css"]
      });
      setTimeout(() => {
        chrome.tabs.sendMessage(tab.id, { action: "togglePanel" });
      }, 200);
    } catch (err) {
      console.error("Cannot inject:", err);
    }
  }
});

// Message handler
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === "openGeminiAndImprove") {
    handleOpenGemini(msg.url, sender, sendResponse);
    return true;
  }
  if (msg.action === "improveResultRelay") {
    handleImproveResult(msg.text, sender, msg.mode);
    sendResponse({ ok: true });
    return true;
  }
  if (msg.action === "improveErrorRelay") {
    handleImproveError(msg.error, sender, msg.mode);
    sendResponse({ ok: true });
    return true;
  }
  if (msg.action === "CDP_ATTACH") {
    handleCdpAttach(sender, sendResponse);
    return true;
  }
  if (msg.action === "CDP_DETACH") {
    handleCdpDetach(sender, sendResponse);
    return true;
  }
  if (msg.action === "CDP_TRUSTED_CLICK") {
    handleCdpTrustedClick(msg.x, msg.y, sender, sendResponse, msg.hoverOnly);
    return true;
  }
  return false;
});

async function handleOpenGemini(url, sender, sendResponse) {
  try {
    const panelTabId = sender.tab && sender.tab.id;
    if (!panelTabId) {
      sendResponse({ ok: false, error: "No sender tab" });
      return;
    }

    const newTab = await chrome.tabs.create({
      url: url,
      active: true,
      openerTabId: panelTabId
    });

    currentImproveJob = {
      panelTabId,
      geminiTabId: newTab.id,
      startedAt: Date.now()
    };

    setTimeout(() => {
      if (currentImproveJob && currentImproveJob.geminiTabId === newTab.id) {
        chrome.tabs.sendMessage(panelTabId, {
          action: "improveError",
          error: "Quá thời gian chờ Gemini (3 phút). Vui lòng thử lại."
        }).catch(() => {});
        currentImproveJob = null;
      }
    }, 3 * 60 * 1000);

    sendResponse({ ok: true });
  } catch (e) {
    console.error("[AICOMPLEX-BG] handleOpenGemini error:", e);
    sendResponse({ ok: false, error: e.message });
  }
}

async function handleImproveResult(text, sender, mode) {
  if (!currentImproveJob) return;
  const { panelTabId, geminiTabId } = currentImproveJob;
  if (sender.tab && sender.tab.id !== geminiTabId) return;

  // Route theo mode: "improve" → improveDone, "creative" → creativeDone
  const action = (mode === "creative") ? "creativeDone" : "improveDone";
  try {
    await chrome.tabs.sendMessage(panelTabId, {
      action: action,
      text: text
    });
  } catch (e) {
    console.error("[AICOMPLEX-BG] Cannot send to panel:", e);
  }
  currentImproveJob = null;
}

async function handleImproveError(errMsg, sender, mode) {
  if (!currentImproveJob) return;
  const { panelTabId, geminiTabId } = currentImproveJob;
  if (sender.tab && sender.tab.id !== geminiTabId) return;

  const action = (mode === "creative") ? "creativeError" : "improveError";
  try {
    await chrome.tabs.sendMessage(panelTabId, {
      action: action,
      error: errMsg
    });
  } catch (e) {
    console.error("[AICOMPLEX-BG] Cannot send error to panel:", e);
  }
  currentImproveJob = null;
}

// ==================== CDP TRUSTED CLICK (attach-once) ====================
// Google Flow kiểm tra event.isTrusted trên nút submit + detect giả lập keyboard → đen màn hình.
// Giải pháp duy nhất: dùng chrome.debugger Input.dispatchMouseEvent → event isTrusted:true.
//
// Cơ chế attach-once:
//   - CDP_ATTACH: gọi 1 lần trước khi bắt đầu run, attach debugger và giữ suốt session
//   - CDP_TRUSTED_CLICK: gửi mouse event tại tọa độ (x,y), yêu cầu đã attach trước
//   - CDP_DETACH: gọi sau khi run xong, giải phóng debugger
// Tránh attach/detach liên tục gây lỗi + banner nhấp nháy.

const attachedTabs = new Set();

async function handleCdpAttach(sender, sendResponse) {
  const tabId = sender.tab && sender.tab.id;
  if (!tabId) {
    sendResponse({ ok: false, error: "No sender tab" });
    return;
  }

  // Đã attach rồi thì return ok luôn
  if (attachedTabs.has(tabId)) {
    console.log("[AICOMPLEX-BG] CDP đã attach sẵn tab", tabId);
    sendResponse({ ok: true });
    return;
  }

  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    attachedTabs.add(tabId);
    console.log("[AICOMPLEX-BG] CDP attach thành công tab", tabId);
    sendResponse({ ok: true });
  } catch (e) {
    if (e.message && e.message.includes("Already attached")) {
      attachedTabs.add(tabId);
      console.log("[AICOMPLEX-BG] CDP đã attach từ trước tab", tabId);
      sendResponse({ ok: true });
    } else {
      console.error("[AICOMPLEX-BG] CDP attach fail:", e.message);
      sendResponse({ ok: false, error: e.message });
    }
  }
}

async function handleCdpDetach(sender, sendResponse) {
  const tabId = sender.tab && sender.tab.id;
  if (!tabId) {
    sendResponse({ ok: true });
    return;
  }

  attachedTabs.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
    console.log("[AICOMPLEX-BG] CDP detach tab", tabId);
  } catch (e) {
    // Không sao nếu đã detach rồi
  }
  sendResponse({ ok: true });
}

async function handleCdpTrustedClick(x, y, sender, sendResponse, hoverOnly) {
  const tabId = sender.tab && sender.tab.id;
  if (!tabId) {
    sendResponse({ ok: false, error: "No sender tab" });
    return;
  }

  // Nếu chưa attach → thử attach ngay (phòng trường hợp quên gọi CDP_ATTACH)
  if (!attachedTabs.has(tabId)) {
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
      attachedTabs.add(tabId);
      console.log("[AICOMPLEX-BG] CDP auto-attach tab", tabId);
    } catch (e) {
      if (e.message && e.message.includes("Already attached")) {
        attachedTabs.add(tabId);
      } else {
        console.error("[AICOMPLEX-BG] CDP auto-attach fail:", e.message);
        sendResponse({ ok: false, error: "Không attach được debugger: " + e.message });
        return;
      }
    }
  }

  try {
    // mouseMoved (hover) — luôn gửi
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: x,
      y: y
    });

    // Nếu chỉ hover → dừng ở đây
    if (hoverOnly) {
      sendResponse({ ok: true });
      return;
    }

    // mousePressed → mouseReleased (full click sequence cho isTrusted:true)
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: x,
      y: y,
      button: "left",
      clickCount: 1
    });

    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: x,
      y: y,
      button: "left",
      clickCount: 1
    });

    sendResponse({ ok: true });
  } catch (e) {
    console.error("[AICOMPLEX-BG] CDP click error:", e.message);
    // Nếu lỗi do detach giữa chừng → xóa khỏi set
    attachedTabs.delete(tabId);
    sendResponse({ ok: false, error: e.message });
  }
}

// Cleanup khi tab đóng hoặc debugger bị detach bởi user
chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId) {
    attachedTabs.delete(source.tabId);
    console.log("[AICOMPLEX-BG] CDP detach (reason:", reason, ") tab", source.tabId);
  }
});
