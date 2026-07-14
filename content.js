/* ============================================================
   AICOMPLEX - Chrome Extension Content Script v2
   Flow Integration: upload ảnh + gõ prompt + chọn setting + run
   ============================================================ */
(function () {
  if (window.__AICOMPLEX_LOADED__) return;
  window.__AICOMPLEX_LOADED__ = true;

  // ==================== DETECT TAB GEMINI ====================
  // Nếu đang ở tab Gemini -> chạy automation runner, không build panel
  const IS_GEMINI_TAB = /^https:\/\/gemini\.google\.com\//i.test(location.href);

  if (IS_GEMINI_TAB) {
    runGeminiAutomation();
    return;
  }

  async function runGeminiAutomation() {
    // Helper sleep
    const _sleep = ms => new Promise(r => setTimeout(r, ms));

    // Đợi đến khi có job cải thiện trong storage
    let job = null;
    try {
      const data = await chrome.storage.local.get("aicImproveJob");
      job = data.aicImproveJob;
    } catch (e) {
      console.error("[AICOMPLEX-GEMINI] storage error:", e);
      return;
    }
    if (!job || job.status === "done") return;
    // Nếu job tạo quá lâu (>5 phút) thì bỏ qua
    if (Date.now() - job.createdAt > 5 * 60 * 1000) return;

    console.log("[AICOMPLEX-GEMINI] Bắt đầu automation");

    // Đánh dấu đang xử lý
    try { await chrome.storage.local.set({ aicImproveJob: { ...job, status: "running" } }); } catch {}

    // ===== 1. Đợi UI Gemini load xong =====
    await _sleep(3000);

    // ===== 1.5. Xử lý trang preview share Gem (khi không phải chủ Gem) =====
    // Khi user click link share Gem (vd: gemini.google.com/gem/<id>?usp=sharing),
    // Gemini sẽ render 1 trang preview với:
    //   - Card lớn hiển thị tên Gem + mô tả ("PROMPT KIẾN TRÚC AICOMPLEX...")
    //   - Nút "Try this Gem" / "Bắt đầu chat" / "Start chat" để mở khung chat thật
    // Nếu KHÔNG click nút này → ô prompt vẫn ẩn / khi gõ thì gửi xong vẫn hiện cả phần intro
    // → Phải click nó trước khi tiến hành paste ảnh
    function findStartGemButton() {
      const btns = Array.from(document.querySelectorAll('button, [role="button"], a'));
      for (const b of btns) {
        const txt = ((b.innerText || b.textContent || "") + " " + (b.getAttribute("aria-label") || "")).toLowerCase().trim();
        if (!txt) continue;
        // Các pattern phổ biến của nút bắt đầu chat trên trang share Gem
        const patterns = [
          "try this gem",
          "use this gem",
          "start chat",
          "start chatting",
          "bắt đầu chat",
          "thử gem này",
          "dùng gem này",
          "sử dụng gem này",
          "chat with this gem",
          "open in gemini",
          "mở trong gemini"
        ];
        if (patterns.some(p => txt.includes(p))) {
          const r = b.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            return b;
          }
        }
      }
      return null;
    }

    // Thử click nút "Try this Gem" tối đa 5 giây
    const startBtnDeadline = Date.now() + 5000;
    let clickedStart = false;
    while (Date.now() < startBtnDeadline) {
      const startBtn = findStartGemButton();
      if (startBtn) {
        console.log("[AICOMPLEX-GEMINI] Phát hiện trang preview share Gem, click nút bắt đầu");
        startBtn.click();
        clickedStart = true;
        await _sleep(2500); // đợi UI chuyển sang khung chat thật
        break;
      }
      // Nếu đã có ô input rồi (chủ Gem) thì thoát luôn, không cần click
      const hasInput = document.querySelector('[contenteditable="true"]');
      if (hasInput) {
        const r = hasInput.getBoundingClientRect();
        if (r.width >= 200 && r.height >= 20) break;
      }
      await _sleep(500);
    }
    if (clickedStart) {
      console.log("[AICOMPLEX-GEMINI] Đã chuyển từ preview sang khung chat");
    }

    // Hàm tìm ô prompt input trên Gemini
    function findGeminiInput() {
      const candidates = [];
      // Gemini dùng contenteditable rich-textarea
      document.querySelectorAll('[contenteditable="true"]').forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.width < 200 || r.height < 20) return;
        const aria = (el.getAttribute("aria-label") || "").toLowerCase();
        let score = 0;
        if (aria.includes("prompt") || aria.includes("nhập") || aria.includes("hỏi") || aria.includes("ask") || aria.includes("message")) score += 50;
        if (r.width > 300) score += 20;
        // Vùng input thường nằm dưới
        if (r.top > window.innerHeight * 0.4) score += 30;
        candidates.push({ el, score });
      });
      // Fallback textarea
      document.querySelectorAll("textarea").forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.width < 200 || r.height < 20) return;
        candidates.push({ el, score: 5 });
      });
      candidates.sort((a, b) => b.score - a.score);
      return candidates.length ? candidates[0].el : null;
    }

    // Đợi input xuất hiện
    let promptEl = null;
    const inputTimeout = Date.now() + 30000;
    while (Date.now() < inputTimeout) {
      promptEl = findGeminiInput();
      if (promptEl) break;
      await _sleep(500);
    }
    if (!promptEl) {
      console.error("[AICOMPLEX-GEMINI] Không tìm thấy ô prompt Gemini");
      try {
        await chrome.runtime.sendMessage({ action: "improveErrorRelay", error: "Không tìm thấy ô prompt Gemini. Có thể bạn cần đăng nhập trước.", mode: job.mode || "improve" });
      } catch {}
      return;
    }
    console.log("[AICOMPLEX-GEMINI] Đã tìm thấy input");

    // ===== 2. Paste ảnh vào ô prompt =====
    async function pasteImageToGemini(targetEl, dataUrl, name, type) {
      try {
        // Convert dataUrl -> File
        const res = await fetch(dataUrl);
        const blob = await res.blob();
        const file = new File([blob], name || "image.png", { type: blob.type || type || "image/png" });

        targetEl.focus();
        targetEl.click();
        await _sleep(200);

        const dt = new DataTransfer();
        dt.items.add(file);
        const evt = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
        try { Object.defineProperty(evt, "clipboardData", { value: dt }); } catch {}
        targetEl.dispatchEvent(evt);
        await _sleep(500);
        return true;
      } catch (e) {
        console.error("[AICOMPLEX-GEMINI] Paste error:", e);
        return false;
      }
    }
    await pasteImageToGemini(promptEl, job.imageDataUrl, job.imageName, job.imageType);

    // ===== 3. Đợi Gemini xử lý ảnh upload (preview xuất hiện) =====
    await _sleep(2500);

    // ===== 4. Gửi tin nhắn (Enter) =====
    function pressEnter(el) {
      el.focus();
      const enterEvents = ["keydown", "keypress", "keyup"];
      for (const t of enterEvents) {
        el.dispatchEvent(new KeyboardEvent(t, {
          key: "Enter", code: "Enter", keyCode: 13, which: 13,
          bubbles: true, cancelable: true
        }));
      }
    }

    // Tìm và click nút send (mũi tên)
    function findGeminiSendButton() {
      const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
      for (const b of btns) {
        const aria = (b.getAttribute("aria-label") || "").toLowerCase();
        if (aria.includes("send") || aria.includes("submit") || aria.includes("gửi")) {
          if (!b.disabled && b.getAttribute("aria-disabled") !== "true") {
            const r = b.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) return b;
          }
        }
      }
      return null;
    }

    // Thử click nút send
    let sent = false;
    const sendDeadline = Date.now() + 8000;
    while (Date.now() < sendDeadline && !sent) {
      const sendBtn = findGeminiSendButton();
      if (sendBtn) {
        sendBtn.click();
        console.log("[AICOMPLEX-GEMINI] Click send button");
        sent = true;
      } else {
        await _sleep(400);
      }
    }
    if (!sent) {
      // Fallback: nhấn Enter
      pressEnter(promptEl);
      console.log("[AICOMPLEX-GEMINI] Fallback press Enter");
    }

    // ===== 5. Đợi câu trả lời stream xong =====
    // Tìm message cuối của Gemini, đợi text ổn định
    // CHỈ lấy đúng response của MODEL, loại bỏ:
    //   - User message (ảnh + prompt người dùng)
    //   - Intro/header của Gem (vd: "PROMPT KIẾN TRÚC AICOMPLEX said...")
    //   - Element cha lồng nhau (tránh trùng nội dung)
    //   - Card mô tả Gem trên trang share (gem-card, bot-card, intro)

    // Helper: kiểm tra element có phải là intro card / Gem description không
    function isGemIntroCard(el) {
      if (!el) return false;
      // Check selector của intro card
      const introSelectors = [
        '.gem-card', '.bot-card', '.gem-intro', '.gem-description',
        '.bot-info', '.gem-info', '.share-preview', '.gem-preview',
        '[class*="gem-card"]', '[class*="bot-card"]', '[class*="gem-intro"]',
        '[class*="introduction"]', '[class*="welcome"]', '[class*="bot-greeting"]'
      ];
      for (const sel of introSelectors) {
        try {
          if (el.matches && el.matches(sel)) return true;
          if (el.closest && el.closest(sel)) return true;
        } catch {}
      }
      // Heuristic: nếu element chứa nút "Try this Gem" / "Use this Gem" → là intro card
      const buttons = el.querySelectorAll ? el.querySelectorAll('button, [role="button"]') : [];
      for (const b of buttons) {
        const t = ((b.innerText || b.textContent || "") + " " + (b.getAttribute("aria-label") || "")).toLowerCase();
        if (t.includes("try this gem") || t.includes("use this gem") ||
            t.includes("bắt đầu chat") || t.includes("thử gem")) {
          return true;
        }
      }
      return false;
    }

    function findLastGeminiResponse() {
      // Bước 1: Tìm tất cả model-response (ưu tiên cao nhất - đây là tag chuẩn của Gemini)
      // Mỗi <model-response> chỉ chứa 1 lượt trả lời của AI, KHÔNG chứa tên Gem hay user message.
      let modelResponses = Array.from(document.querySelectorAll('model-response'));

      // Loại bỏ những element nằm trong user message hoặc intro card
      modelResponses = modelResponses.filter(el => {
        const userParent = el.closest('[data-message-author-role="user"], user-query, .user-query, .query-text');
        if (userParent) return false;
        if (isGemIntroCard(el)) return false;
        return true;
      });

      // Lấy response CUỐI CÙNG đã có nội dung
      for (let i = modelResponses.length - 1; i >= 0; i--) {
        const el = modelResponses[i];
        // Ưu tiên đọc từ <message-content> bên trong (chỉ chứa nội dung trả lời)
        const inner = el.querySelector('message-content, .markdown, .model-response-text');
        const target = inner || el;
        const text = (target.innerText || target.textContent || "").trim();
        if (text.length > 30) {
          return { el: target, text, len: text.length };
        }
      }

      // Bước 2: Fallback - tìm theo data-message-author-role="model"
      let modelMsgs = Array.from(document.querySelectorAll('[data-message-author-role="model"]'));
      modelMsgs = modelMsgs.filter(el => {
        if (isGemIntroCard(el)) return false;
        // Loại bỏ element cha lồng nhau: nếu có 1 modelMsg khác là descendant của el → bỏ el (giữ con)
        return !modelMsgs.some(other => other !== el && el.contains(other));
      });
      for (let i = modelMsgs.length - 1; i >= 0; i--) {
        const el = modelMsgs[i];
        const inner = el.querySelector('message-content, .markdown');
        const target = inner || el;
        const text = (target.innerText || target.textContent || "").trim();
        if (text.length > 30) {
          return { el: target, text, len: text.length };
        }
      }

      // Bước 3: Fallback cuối - tìm <message-content> không nằm trong user message hay intro
      const msgContents = Array.from(document.querySelectorAll('message-content'));
      const valid = msgContents.filter(el => {
        const userParent = el.closest('[data-message-author-role="user"], user-query, .user-query, .query-text');
        if (userParent) return false;
        if (isGemIntroCard(el)) return false;
        // Phải có cha là model-response hoặc có role=model gần đó
        const modelParent = el.closest('model-response, [data-message-author-role="model"]');
        return !!modelParent;
      });
      for (let i = valid.length - 1; i >= 0; i--) {
        const el = valid[i];
        const text = (el.innerText || el.textContent || "").trim();
        if (text.length > 30) {
          return { el, text, len: text.length };
        }
      }

      return null;
    }

    // ===== 5b. ĐỢI GEMINI STREAM XONG =====
    // Detect: nút "Stop generating" / "Stop" biến mất + giữ ổn định
    function findStopGeneratingButton() {
      const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
      for (const b of btns) {
        const aria = (b.getAttribute("aria-label") || "").toLowerCase();
        const txt = (b.innerText || b.textContent || "").toLowerCase().trim();
        if (aria.includes("stop generating") || aria.includes("stop response") ||
            aria.includes("dừng tạo") || aria.includes("dừng phản hồi") ||
            txt === "stop" || txt === "dừng") {
          const r = b.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) return b;
        }
      }
      return null;
    }

    // Đợi text trả về ổn định: dùng đồng thời 2 tín hiệu
    //   (a) nút Stop generating biến mất
    //   (b) text từ DOM không thay đổi trong 3 giây
    let lastText = "";
    let stableSince = Date.now();
    let stoppedSince = 0;
    const responseDeadline = Date.now() + 120000; // tối đa 2 phút
    let finalText = "";

    while (Date.now() < responseDeadline) {
      const stillStreaming = !!findStopGeneratingButton();
      const resp = findLastGeminiResponse();
      const currentText = resp ? resp.text : "";

      // Cập nhật trạng thái stream
      if (!stillStreaming) {
        if (stoppedSince === 0) stoppedSince = Date.now();
      } else {
        stoppedSince = 0;
      }

      if (currentText && currentText.length > 30) {
        if (currentText === lastText) {
          // Text ổn định
          const stableMs = Date.now() - stableSince;
          // Cần: ổn định ≥ 3s VÀ stream đã xong ≥ 1.5s
          if (stableMs >= 3000 && stoppedSince > 0 && (Date.now() - stoppedSince) >= 1500) {
            finalText = currentText;
            break;
          }
        } else {
          lastText = currentText;
          stableSince = Date.now();
        }
      } else {
        stableSince = Date.now();
      }
      await _sleep(800);
    }

    if (!finalText) finalText = lastText;

    if (!finalText) {
      console.error("[AICOMPLEX-GEMINI] Không lấy được response");
      try {
        await chrome.runtime.sendMessage({ action: "improveErrorRelay", error: "Gemini không trả lời hoặc UI khác bình thường", mode: job.mode || "improve" });
      } catch {}
      return;
    }

    console.log("[AICOMPLEX-GEMINI] Response (raw):", finalText.substring(0, 400));

    // ===== 5c. CẮT TEXT THEO MARKER =====
    // Mọi prompt mà Gem trả về đều BẮT ĐẦU bằng basePrompt:
    //   - Mặc định: "ảnh chụp thực tế" / "ảnh chụp"
    //   - Tab Chỉnh sửa: "chỉnh vùng bôi đỏ thành"
    // Vì vậy: tìm vị trí marker đầu tiên trong text → cắt từ đó về sau
    // → Mọi rác phía trước (tên Gem, "Custom Gem", "Đang tải...", "said") đều bị bỏ.
    function cutByMarker(text, marker) {
      if (!text || !marker) return text;
      // Tìm case-insensitive
      const lower = text.toLowerCase();
      const m = marker.toLowerCase().trim();
      // Lấy chỉ chữ đầu của marker để match rộng (vd "ảnh chụp" thay vì "ảnh chụp thực tế")
      const shortMarker = m.split(/\s+/).slice(0, 2).join(" ");
      let idx = lower.indexOf(shortMarker);
      if (idx < 0) {
        // Thử với chỉ 1 từ đầu
        const firstWord = m.split(/\s+/)[0];
        if (firstWord && firstWord.length >= 3) {
          idx = lower.indexOf(firstWord);
        }
      }
      if (idx >= 0) {
        return text.substring(idx);
      }
      return null; // không tìm thấy
    }

    const markerHint = (job.basePromptMarker || "ảnh chụp").toLowerCase();
    // Thử list marker theo độ ưu tiên
    const markersToTry = [];
    if (markerHint) markersToTry.push(markerHint);
    // Luôn fallback các marker phổ biến
    if (!markersToTry.includes("ảnh chụp")) markersToTry.push("ảnh chụp");
    if (!markersToTry.includes("chỉnh vùng bôi đỏ")) markersToTry.push("chỉnh vùng bôi đỏ");

    let cutText = null;
    for (const mk of markersToTry) {
      const result = cutByMarker(finalText, mk);
      if (result) {
        cutText = result;
        console.log("[AICOMPLEX-GEMINI] Cắt theo marker:", mk);
        break;
      }
    }

    if (cutText) {
      finalText = cutText;
    } else {
      console.warn("[AICOMPLEX-GEMINI] Không tìm thấy marker, dùng strip header");
    }

    // ===== 5d. STRIP CLEANUP (làm sạch thêm) =====
    function stripGemHeader(s) {
      const patterns = [
        // "<TÊN GEM> said" / "said:" / "nói:" / "trả lời:" ở đầu
        /^\s*[^\n]{1,150}?\s+(said|nói|trả lời|đã nói|says)\s*[:.]?\s*\n+/i,
        // Tên VIẾT HOA + dấu ":" ở đầu (vd: "AICOMPLEX:", "PROMPT KIẾN TRÚC AICOMPLEX:")
        /^\s*[A-ZÀ-Ỹ][A-ZÀ-Ỹ0-9 \-_]{2,100}\s*:\s*\n+/,
        // Dòng "Custom Gem" / "Đang tải Nano Banana 2..." (placeholder hiển thị khi load)
        /^\s*(custom gem|đang tải[^\n]*|loading[^\n]*)\s*\n+/i,
        // Tiền tố "Prompt:" / "Đây là prompt:" / "Kết quả:"
        /^\s*(prompt|đây là prompt|prompt cải thiện|prompt mới|kết quả|đây là kết quả)\s*[:\-]?\s*\n*/i,
        // Markdown code fence ``` ở đầu
        /^```[a-z]*\s*\n?/i,
        // Dấu nháy bao quanh
        /^["'`]+/,
        // Markdown bold/italic asterisks ở đầu
        /^\*+/
      ];
      let prev = "";
      let safety = 10;
      while (s !== prev && safety-- > 0) {
        prev = s;
        for (const p of patterns) {
          s = s.replace(p, "");
        }
        s = s.trim();
      }
      // Strip ở cuối
      s = s.replace(/\n?```\s*$/, "")
           .replace(/["'`]+$/, "")
           .replace(/\*+$/, "")
           .trim();
      return s;
    }

    finalText = stripGemHeader(finalText);

    console.log("[AICOMPLEX-GEMINI] Response (cleaned):", finalText.substring(0, 400));

    // ===== 6. Gửi kết quả về panel qua background =====
    try {
      await chrome.runtime.sendMessage({
        action: "improveResultRelay",
        text: finalText,
        mode: job.mode || "improve" // "improve" hoặc "creative"
      });
    } catch (e) {
      console.error("[AICOMPLEX-GEMINI] Cannot send result:", e);
    }
  }

  // ==================== DỮ LIỆU CÁC LỰA CHỌN ====================
  // Mỗi lựa chọn có {label} hiển thị ngắn gọn trong dropdown, {value} là nội dung đầy đủ đẩy vào prompt
  const BOI_CANH_LIST = [
    {
      label: "Đường phố Việt Nam",
      value: "nằm trên đường phố Việt Nam"
    },
    {
      label: "Làng quê Việt Nam",
      value: "ở vùng làng quê Việt Nam"
    },
    {
      label: "Vườn châu Âu rộng",
      value: "nằm trong vườn châu Âu rộng, lối đi lát đá, tượng thần và cây cắt tỉa hình khối"
    },
    {
      label: "Biệt thự KĐT Hà Nội (không nhà hàng xóm)",
      value: "Bối cảnh ngôi biệt thự nằm trong 1 khu đô thị cao cấp ở Hà Nội Việt Nam với 2 bên hông là khu đất trống với thảm cỏ xanh trồng cây nhiệt đới gọn gàng, phía trước là vỉa hè và đường giao thông sạch sẽ, có 1 người Việt Nam mặc đồ trắng đi nhanh qua trên vỉa hè tạo hiệu ứng blur nhẹ, (không có nhà hàng xóm)."
    },
    {
      label: "Nhà phố Hội An (đất trống 2 bên)",
      value: "Ngôi nhà nằm trên đường phố ở Hội An với 2 bên là khu đất trống trồng cây xanh nhiệt đới gọn gàng (chuối, xoài, cây bụi), phía trước là con đường nhựa sạch sẽ, phía trước có 1 người đàn ông đi qua, người đàn ông bị hiệu ứng nhòe do di chuyển nhanh"
    },
    {
      label: "Biệt thự KĐT Hà Nội (có nhà hàng xóm)",
      value: "Ngôi biệt thự nằm trong 1 khu đô thị cao cấp ở Hà Nội Việt Nam với 2 bên là nhà hàng xóm, phía trước là vỉa hè và đường giao thông sạch sẽ, có 1 người Việt Nam mặc đồ trắng đi nhanh qua trên vỉa hè tạo hiệu ứng blur nhẹ"
    }
  ];

  const ANH_SANG_LIST = [
    {
      label: "Ban ngày trời trong xanh",
      value: "Ánh sáng ban ngày tự nhiên, trời trong xanh"
    },
    {
      label: "Ban đêm ánh trăng + đèn",
      value: "Ánh sáng ban đêm, ánh trăng chiếu sáng toàn cảnh, nhấn mạnh đèn nội thất và ngoại thất"
    },
    {
      label: "Sương mù sáng sớm",
      value: "Sương mù dày đặc vào sáng sớm tạo cảm giác huyền ảo"
    },
    {
      label: "Vừa mưa xong, mây nhẹ",
      value: "Trời vừa mưa xong đường hơi ướt, bầu trời mây nhẹ"
    },
    {
      label: "Nắng vàng 16h30",
      value: "Ánh nắng vàng lúc 16h30 tạo bóng đổ sắc nét, làm nổi bật chất liệu đá và gỗ, không gian sang trọng và tĩnh lặng"
    },
    {
      label: "Trời âm u overcast",
      value: "Trời âm u nhiều mây, ánh sáng trắng overcast không có nắng, bóng đổ nhẹ"
    },
    {
      label: "Hoàng hôn cam + đèn vàng",
      value: "Trời hoàng hôn, bầu trời chuyển dần từ xanh sang cam nhạt, ánh nắng chiều tà ấm áp chiếu qua tán cây tạo bóng đổ lên mặt đường và công trình, bên trong công trình bật sáng đèn nội thất tầng 1 ấm áp dịu nhẹ"
    },
    {
      label: "Blue hour + đèn vàng ấm",
      value: "Ánh sáng & mood: chạng vạng xanh (blue hour) sau hoàng hôn, bầu trời xanh đậm mịn, ánh sáng môi trường dịu, tương phản vừa; bên trong nhà phát ánh đèn vàng ấm dịu nhẹ ở tầng 1 tạo cảm giác ấm áp đối lập với trời xanh, bóng đổ mềm, không gắt"
    },
    {
      label: "Mùa xuân tươi sáng",
      value: "Mùa xuân ánh sáng daylight ~5500K, shadow mềm edge vừa, GI ổn định; cây xanh tươi mơn mởn, lá non màu xanh nhạt pha vàng, tone ấm trung tính, mood tươi sáng, năng động, tràn đầy sức sống mùa xuân"
    },
    {
      label: "Mùa thu lãng mạn",
      value: "Mùa thu ánh sáng Golden hour ~4500K, shadow dài edge vừa, GI ổn định; bề mặt vật liệu phản xạ diffuse; cây lá chuyển màu vàng cam đỏ và đang rụng dần xuống đường tone ấm chủ đạo, mood lãng mạn, trầm tĩnh, đẹp mùa thu"
    },
    {
      label: "Mùa đông trầm lặng",
      value: "Mùa đông ánh sáng daylight ~5500K, shadow mềm edge nhẹ, GI ổn định; bề mặt vật liệu phản xạ diffuse; cây lá thưa hoặc rụng, tone lạnh trung tính, mood yên tĩnh, trầm lặng, cảm giác lạnh mùa đông"
    },
    {
      label: "Midday nắng gắt",
      value: "Ánh sáng Midday nắng gắt, direct sunlight ~5500K chiếu front–top tạo hard shadow sắc nét, contrast cao; bầu trời xanh đậm clear sky đóng vai trò skylight ~6500K fill nhẹ; cast shadow rõ từ cây và dây điện; GI yếu; bề mặt matte phản xạ diffuse nhẹ"
    },
    {
      label: "Sáng sớm ẩm, nắng xuyên tán cây",
      value: "Ánh sáng Sáng sớm ẩm, ánh nắng xuyên tán cây ~3200K tạo dappled light và volumetric light nhẹ qua haze; skylight ~6500K fill mềm; shadow loang, contrast thấp; backlight nhẹ; GI cao; bề mặt ẩm tăng diffuse, phản xạ dịu"
    },
    {
      label: "Ngược sáng Golden hour",
      value: "Ngược sáng: ánh sáng Golden hour backlighting nhẹ, nắng xiên góc thấp ~4500K từ phía sau tạo rim light; facade trong open shadow nhận skylight ~6500K; GI tự nhiên, shadow mềm, contrast thấp, bề mặt matte phản xạ khuếch tán"
    },
    {
      label: "Twilight + đèn nội thất ấm",
      value: "Ánh sáng twilight, skylight trên cao ~5500K, shadow mềm edge nhẹ, contrast trung bình, GI ổn định; ánh sáng nội thất warm ~3100K chiếu ra từ cửa sổ và gầm mái; bầu trời gradient cam hồng dịu (hoàng hôn) với 1 vài gợn mây trắng hồng, bề mặt matte phản xạ diffuse, tone trung tính kết hợp ấm, mood hiện đại tĩnh lặng, thư giãn"
    },
    {
      label: "Trời mưa cinematic",
      value: "Trời mưa, ánh sáng diffuse mờ ~5500K, shadow mềm edge vừa, GI ổn định; bề mặt bê tông/matte phản xạ diffuse, tone trung tính ẩm ướt, mood tĩnh lặng, cinematic, kịch tính, cảm giác mưa và ẩm ướt"
    },
    {
      label: "Golden hour nhẹ, nắng xiên",
      value: "Ánh sáng Golden hour nhẹ, ánh nắng xiên góc thấp ~4500K tạo directional light, shadow mềm kéo dài; skylight fill lạnh ~6500K; GI tự nhiên; facade sáng, contrast thấp; bề mặt matte, phản xạ khuếch tán nhẹ"
    }
  ];

  // Ánh sáng riêng cho tab Nội thất
  const ANH_SANG_NOI_THAT_LIST = [
    {
      label: "Studio đều, không bóng gắt",
      value: "Ánh sáng studio với nguồn sáng đều từ nhiều hướng, không bóng gắt, độ sáng cân bằng, làm nổi bật toàn bộ không gian và vật liệu, màu sắc trung thực, cảm giác sạch sẽ, chuyên nghiệp, phù hợp ảnh thương mại nội thất"
    },
    {
      label: "Tự nhiên xuyên tán cây",
      value: "Ánh sáng tự nhiên xuyên qua tán cây tạo pattern bóng đổ trên sàn và tường, ánh sáng nhấp nhô tự nhiên, kết hợp màu xanh của cây, không gian mang cảm giác thư giãn, gần gũi thiên nhiên, resort vibe"
    },
    {
      label: "Golden hour cinematic",
      value: "Ánh sáng golden hour ấm áp chiếu xiên qua cửa kính lớn, tia nắng dài tạo bóng đổ mềm trên sàn, ánh sáng vàng cam nhẹ phản chiếu lên bề mặt vật liệu gỗ và đá, độ tương phản thấp, không gian mang cảm giác sang trọng, thư giãn, cinematic, ánh sáng volumetric nhẹ xuyên qua rèm mỏng"
    },
    {
      label: "Backlight silhouette nghệ thuật",
      value: "Ánh sáng ngược từ phía sau chiếu vào không gian qua cửa kính lớn, tạo hiệu ứng silhouette nhẹ, viền sáng quanh vật thể, ánh sáng lan tỏa tạo chiều sâu, không gian có lớp layer rõ ràng, cảm giác nghệ thuật và điện ảnh"
    },
    {
      label: "Lạnh + ấm tương phản hiện đại",
      value: "Ánh sáng chính mang tông xanh trắng lạnh (cool blue light) lan tỏa nhẹ trong không gian, kết hợp với hệ đèn nhân tạo ánh vàng ấm từ đèn hắt trần và đèn trang trí, tạo sự tương phản màu sắc giữa lạnh và ấm, ánh sáng phân lớp rõ ràng giữa foreground và background, bóng đổ mềm nhưng có chiều sâu, vật liệu như kính, kim loại và bề mặt bóng phản xạ ánh sáng nhẹ, không khí mang cảm giác hiện đại, cao cấp"
    },
    {
      label: "Golden hour ấm qua rèm mỏng",
      value: "Ánh sáng tự nhiên ấm áp vào giờ vàng, bóng mềm mờ nhẹ nhàng, ánh sáng xuyên qua rèm mỏng tạo hiệu ứng phản xạ dịu và mềm mại, tông màu ấm trung cổ hiện đại, không CGI, không ánh sáng phẳng hay nhân tạo, ánh sáng phản chiếu chân thực vật lý"
    },
    {
      label: "Daylight + dappled shadow tán cây",
      value: "Ánh sáng tự nhiên daylight ~5500–6000K từ cửa kính lớn, sunlight xuyên qua tán cây tạo dappled shadow, edge vừa, GI ổn định; bề mặt matte và gỗ phản xạ diffuse, tone trung tính ấm, màu sắc dịu, mood thư giãn, tự nhiên, nhẹ nhàng"
    },
    {
      label: "Đèn treo warm + daylight fill",
      value: "Ánh sáng nội thất warm ~3000K từ đèn treo kết hợp daylight fill nhẹ ~5500K từ cửa sổ, shadow mềm edge nhẹ, GI ổn định; bề mặt matte và gỗ phản xạ diffuse, tone ấm chủ đạo, màu sắc nâu-beige dịu, mood tĩnh lặng, ấm áp, cinematic"
    },
    {
      label: "Ban đêm warm cozy intimate",
      value: "Ánh sáng nhân tạo ban đêm warm ~3000–3200K từ đèn treo, đèn bàn, đèn sàn, light layering tạo gradient ánh sáng, shadow mềm edge nhẹ, GI ổn định; bề mặt matte phản xạ diffuse, tone ấm chủ đạo, màu vàng-cam dịu, mood cozy, intimate, cinematic"
    }
  ];

  // Bối cảnh riêng cho tab Quy hoạch
  const BOI_CANH_QH_LIST = [
    {
      label: "Khu đô thị ven sông Việt Nam",
      value: "khu đô thị quy hoạch ven sông tại Việt Nam, có hệ thống giao thông trục chính rõ ràng, các block nhà phố và biệt thự xen kẽ công viên cây xanh, bến du thuyền nhỏ ven sông"
    },
    {
      label: "Khu đô thị ven biển nghỉ dưỡng",
      value: "khu đô thị nghỉ dưỡng ven biển tại Việt Nam, có resort, biệt thự biển, hồ bơi vô cực, đường ven biển và bãi cát trắng, cây dừa và thảm cỏ xanh nhiệt đới"
    },
    {
      label: "Khu đô thị sinh thái có hồ điều hòa",
      value: "khu đô thị sinh thái xanh, trung tâm là hồ điều hòa lớn, xung quanh là công viên cây xanh, các block nhà thấp tầng và cao tầng xen kẽ, hệ thống đường nội khu uốn lượn theo địa hình"
    },
    {
      label: "Khu đô thị mới ngoại ô Hà Nội",
      value: "khu đô thị mới quy hoạch hiện đại ở ngoại ô Hà Nội, gồm chung cư cao tầng, nhà phố thương mại shophouse, công viên trung tâm, trường học và trung tâm thương mại"
    },
    {
      label: "Khu đô thị đồi núi Đà Lạt",
      value: "khu đô thị nghỉ dưỡng quy hoạch theo địa hình đồi núi tại Đà Lạt, biệt thự và villa xen kẽ rừng thông, đường nội khu uốn lượn theo sườn đồi, sương mù nhẹ buổi sáng"
    },
    {
      label: "Khu phức hợp trung tâm thành phố",
      value: "khu phức hợp đa chức năng tại trung tâm thành phố lớn, gồm tòa văn phòng cao tầng, trung tâm thương mại, khách sạn 5 sao, quảng trường công cộng và hệ thống giao thông kết nối metro"
    },
    {
      label: "Làng đô thị truyền thống Việt Nam",
      value: "khu đô thị mang phong cách truyền thống Việt Nam, kiến trúc nhà mái ngói đỏ, sân chung trồng cây xanh, ao cá, đình làng cách điệu, đường lát gạch"
    }
  ];

  // Ánh sáng riêng cho tab Quy hoạch
  const ANH_SANG_QH_LIST = [
    {
      label: "Ban ngày trời quang đãng",
      value: "ánh sáng ban ngày trời quang đãng, mặt trời ở vị trí cao, bóng đổ ngắn rõ nét, màu sắc trung thực, toàn cảnh khu quy hoạch hiện rõ chi tiết"
    },
    {
      label: "Sáng sớm sương nhẹ",
      value: "ánh sáng sáng sớm với sương mù nhẹ phủ trên mặt đất, ánh nắng vàng dịu hắt ngang, không khí trong lành, công trình và cây xanh phủ một lớp ánh sáng mềm"
    },
    {
      label: "Hoàng hôn vàng cam",
      value: "ánh sáng hoàng hôn vàng cam phủ toàn cảnh khu đô thị, bóng đổ dài tạo chiều sâu cho mặt bằng, các tòa nhà phản chiếu ánh nắng cuối ngày, không khí ấm áp lãng mạn"
    },
    {
      label: "Blue hour + đèn đô thị",
      value: "blue hour sau hoàng hôn, bầu trời xanh đậm, hệ thống đèn đường, đèn công trình và đèn trang trí công viên đồng loạt thắp sáng, tạo bức tranh đô thị sống động"
    },
    {
      label: "Ban đêm thắp sáng toàn khu",
      value: "khu đô thị về đêm, đèn đường, đèn các tòa nhà, đèn trang trí cảnh quan đồng loạt phát sáng, hệ thống chiếu sáng quy hoạch khoa học, không khí nhộn nhịp"
    },
    {
      label: "Trời âm u ánh sáng đều",
      value: "trời âm u nhiều mây, ánh sáng overcast trắng dịu phủ đều toàn khu, không có bóng đổ gắt, phù hợp ảnh diễn họa kỹ thuật quy hoạch"
    }
  ];

  // Góc camera riêng cho tab Quy hoạch
  const GOC_CAMERA_QH_LIST = [
    {
      label: "Top-down 2D (mặt bằng)",
      value: "góc nhìn vuông góc từ trên xuống top-down view giống mặt bằng kiến trúc 2D, thấy rõ phân khu chức năng, hệ thống đường giao thông, mảng xanh và các block công trình"
    },
    {
      label: "Bird-eye 45° toàn cảnh",
      value: "góc nhìn bird-eye 45 độ toàn cảnh khu quy hoạch, thấy được bố cục tổng thể, công trình, đường giao thông và cảnh quan xung quanh"
    },
    {
      label: "Aerial drone cao",
      value: "góc nhìn aerial drone shot từ rất cao, lấy trọn toàn bộ khu đô thị và bối cảnh xung quanh, chi tiết kiến trúc rõ nét"
    },
    {
      label: "Phối cảnh mắt chim 30°",
      value: "phối cảnh góc nhìn mắt chim 30 độ, thấy rõ mặt đứng các tòa nhà kết hợp với mặt bằng tổng thể"
    },
    {
      label: "Toàn cảnh ngang tầm cao",
      value: "góc nhìn toàn cảnh panorama ngang tầm cao, thấy được skyline khu đô thị và các công trình điểm nhấn"
    },
    {
      label: "Phối cảnh đi bộ ngang tầm mắt",
      value: "phối cảnh ngang tầm mắt người đi bộ trong khu đô thị, thấy chi tiết vỉa hè, cây xanh, mặt tiền các shophouse và không gian công cộng"
    }
  ];

  // Góc camera - Kiến trúc
  const KIEN_TRUC_GC_LIST = [
    {
      label: "Chính diện mặt tiền đối xứng",
      value: "Góc chụp chính diện mặt tiền công trình, góc nhìn thẳng, đối xứng, lấy trọn vẹn mặt tiền vào khung hình"
    },
    {
      label: "Low-angle hùng vĩ",
      value: "Góc thấp từ dưới nhìn lên (low-angle shot), tạo cảm giác công trình cao lớn, hùng vĩ, các đường thẳng đứng nghiêng nhẹ tạo chiều sâu"
    },
    {
      label: "3/4 từ bên trái",
      value: "Góc nhìn 3/4 từ bên trái, thấy đầy đủ chi tiết mặt bên trái, giữ nguyên bối cảnh đường phố Việt Nam, nhà hàng xóm và bầu trời xanh"
    },
    {
      label: "3/4 từ bên phải",
      value: "Góc nhìn 3/4 từ bên phải, thấy đầy đủ chi tiết mặt bên phải, giữ nguyên bối cảnh đường phố Việt Nam, nhà hàng xóm và bầu trời xanh"
    },
    {
      label: "Toàn cảnh trên cao (high-angle)",
      value: "Chụp từ toàn cảnh trên cao xuống (high-angle shot), thấy được bố cục tổng thể công trình và sân vườn xung quanh"
    },
    {
      label: "Cận cảnh khung trong khung",
      value: "Góc chụp cận cảnh nghệ thuật tập trung vào 1 chi tiết kiến trúc nổi bật, có tiền cảnh là tán cây tạo bố cục khung trong khung"
    },
    {
      label: "Cận cảnh vật liệu + hoa nắng",
      value: "Góc chụp cận cảnh nghệ thuật tập trung vào bề mặt vật liệu nổi bật của công trình, ánh nắng chiếu xiên làm nổi bật chi tiết bề mặt vật liệu và hoa nắng"
    },
    {
      label: "Cận cảnh nghệ thuật 2x2",
      value: "ảnh chụp thực tế góc chụp cận cảnh nghệ thuật, kết quả có 4 ảnh trong 1 lưới 2 x 2"
    },
    {
      label: "Cận cảnh có tiền cảnh 2x2",
      value: "ảnh chụp thực tế góc chụp cận cảnh nghệ thuật có tiền cảnh để tạo chiều sâu cho tấm hình, kết quả có 4 ảnh trong 1 lưới 2 x 2"
    },
    {
      label: "Cận cảnh có cô gái VN 2x2",
      value: "ảnh chụp thực tế góc chụp cận cảnh nghệ thuật có 1 cô gái xinh đẹp người việt nam mặc váy trắng thanh lịch, tóc đen có uốn sóng nhẹ đang thực hiện 1 hoạt động ngẫu nhiên nhẹ nhàng trong không gian, kết quả có 4 ảnh trong 1 lưới 2 x 2, các ảnh nhỏ không lặp view không lặp lại hoạt động"
    }
  ];

  // Góc camera - Nội thất
  const NOI_THAT_GC_LIST = [
    {
      label: "Wide shot toàn cảnh phòng",
      value: "Góc wide shot toàn cảnh phòng, lens 24-28mm, đặt camera ở góc phòng đối diện lấy trọn không gian, giữ đường dọc thẳng đứng (vertical lines straight), bố cục cân đối"
    },
    {
      label: "Chính diện qua trục đối xứng",
      value: "Góc chụp chính diện qua trục đối xứng phòng, đứng giữa lấy trọn 2 bên cân đối, làm nổi bật điểm nhấn trung tâm như giường, tủ TV hoặc bàn ăn"
    },
    {
      label: "Góc 45° từ cửa nhìn vào",
      value: "Góc nhìn 45 độ chéo từ cửa ra vào nhìn vào trong phòng, thấy được chiều sâu không gian, tiền cảnh là cửa hoặc khung cửa, hậu cảnh là cửa sổ lấy sáng"
    },
    {
      label: "Eye-level khi ngồi (1.2m)",
      value: "Góc máy ngang tầm mắt khi ngồi (1.2m), mô phỏng góc nhìn người sử dụng đang thư giãn trên ghế sofa hoặc giường, không gian gần gũi và chân thực"
    },
    {
      label: "Cận cảnh chi tiết vật liệu",
      value: "Góc chụp cận cảnh chi tiết vật liệu cao cấp như vân gỗ, vân đá marble, vân vải lanh, ánh sáng tự nhiên hắt nhẹ làm nổi bật texture và độ tinh xảo"
    },
    {
      label: "Qua khung cửa (frame in frame)",
      value: "Góc chụp qua khung cửa hoặc vách ngăn nhìn vào không gian bên trong, tạo bố cục khung trong khung (frame in frame), tiền cảnh out nét nhẹ, hậu cảnh là không gian chính rõ nét"
    },
    {
      label: "Hướng cửa sổ ngược sáng",
      value: "Góc chụp hướng về cửa sổ lớn lấy sáng tự nhiên, ánh sáng ngược tạo silhouette nhẹ cho đồ nội thất tiền cảnh, viền sáng quanh các vật thể, không gian có chiều sâu cinematic"
    },
    {
      label: "Top-down chi tiết bàn",
      value: "Góc nhìn top-down vuông góc từ trên xuống, lấy chi tiết bố cục bàn ăn, bàn trà hoặc khu vực làm việc, thấy rõ các vật trang trí và texture mặt bàn"
    },
    {
      label: "Cận cảnh nghệ thuật 2x2",
      value: "ảnh chụp thực tế góc chụp cận cảnh nghệ thuật, kết quả có 4 ảnh trong 1 lưới 2 x 2"
    },
    {
      label: "Cận cảnh có tiền cảnh 2x2",
      value: "ảnh chụp thực tế góc chụp cận cảnh nghệ thuật có tiền cảnh để tạo chiều sâu cho tấm hình, kết quả có 4 ảnh trong 1 lưới 2 x 2"
    },
    {
      label: "Cận cảnh có cô gái VN 2x2",
      value: "ảnh chụp thực tế góc chụp cận cảnh nghệ thuật có 1 cô gái xinh đẹp người việt nam mặc váy trắng thanh lịch, tóc đen có uốn sóng nhẹ đang thực hiện 1 hoạt động ngẫu nhiên nhẹ nhàng trong không gian, kết quả có 4 ảnh trong 1 lưới 2 x 2, các ảnh nhỏ không lặp view không lặp lại hoạt động"
    }
  ];

  // Mặt bằng - Đổ màu (style cho mặt bằng kiến trúc)
  const DOMAU_LIST = [
    {
      label: "Tone xám hiện đại minimalist",
      value: "đổ màu mặt bằng theo tone xám hiện đại minimalist, tường đậm xám than, sàn ghi nhạt, đồ nội thất tone trắng/be/gỗ sáng, rendering gọn gàng tinh tế"
    },
    {
      label: "Đầy đủ màu phân khu chức năng",
      value: "đổ màu đầy đủ phân khu chức năng theo quy chuẩn kiến trúc: phòng ngủ tone hồng đào, phòng khách tone vàng kem, bếp tone cam nhạt, WC tone xanh nhạt, ban công tone xanh lá, hành lang tone xám sáng"
    },
    {
      label: "Đen trắng minimalist",
      value: "đổ màu mặt bằng đen trắng minimalist, chỉ dùng tường đen, sàn trắng, line work mảnh và rõ ràng, phong cách diagram architecture"
    },
    {
      label: "Watercolor nghệ thuật",
      value: "đổ màu mặt bằng theo phong cách watercolor nghệ thuật, màu sắc loang nhẹ tự nhiên, tone pastel ấm, có texture giấy vẽ, đồ nội thất vẽ tay"
    },
    {
      label: "Render màu pastel sang trọng",
      value: "đổ màu mặt bằng tone pastel sang trọng, sàn gỗ óc chó nâu ấm, tường be kem, đồ nội thất tone hồng phấn / xanh sage / be / vàng đồng, mood cao cấp"
    },
    {
      label: "Blueprint xanh kỹ thuật",
      value: "đổ màu mặt bằng phong cách blueprint xanh dương kỹ thuật, đường nét trắng trên nền xanh đậm, ghi chú kích thước rõ ràng, phong cách bản vẽ kiến trúc cổ điển"
    },
    {
      label: "Tone gỗ ấm nhiệt đới",
      value: "đổ màu mặt bằng tone gỗ ấm nhiệt đới, sàn gỗ teak nâu vàng, tường kem ấm, nội thất gỗ tự nhiên, có cây xanh nhiệt đới điểm xuyết, mood Indochine"
    }
  ];

  // Mặt bằng 3D - kiểu trình bày
  const MATBANG3D_LIST = [
    {
      label: "Mặt bằng 2D top-down chuẩn",
      value: "thể hiện ở dạng mặt bằng 2D top-down chuẩn, góc nhìn vuông góc từ trên xuống, line work rõ ràng, tỉ lệ chính xác, có thể nhìn rõ tường, cửa, đồ nội thất từ trên"
    },
    {
      label: "Mặt bằng 3D isometric",
      value: "thể hiện ở dạng mặt bằng 3D isometric, góc nhìn 30-30 độ, không có hiệu ứng phối cảnh xa gần, thấy được cả mặt bằng và chiều cao tường + đồ nội thất, phong cách diagram"
    },
    {
      label: "Mặt bằng 3D bird-eye 45°",
      value: "thể hiện ở dạng mặt bằng 3D bird-eye view 45 độ, có hiệu ứng phối cảnh nhẹ, thấy rõ bố cục từng phòng và chiều cao đồ nội thất, mood photorealistic"
    },
    {
      label: "Mặt bằng axonometric cắt lớp",
      value: "thể hiện ở dạng mặt bằng axonometric cắt lớp (cutaway), tường thấp 1m cho thấy không gian bên trong, đồ nội thất và chi tiết sàn rõ nét, phong cách render kỹ thuật"
    },
    {
      label: "Mặt bằng 3D có trần (cắt giả)",
      value: "thể hiện ở dạng mặt bằng 3D có cắt giả phía trên (như cắt nóc nhà), nhìn thấy toàn bộ không gian từ trên xuống với đầy đủ tường + đồ nội thất + chi tiết sàn, có hiệu ứng ánh sáng tự nhiên"
    }
  ];

  const OPTIONS = {
    "Ngoại thất": {
      congTrinh: ["Nhà phố", "Biệt thự", "Chung cư", "Văn phòng", "Khách sạn", "Resort", "Nhà hàng", "Cafe", "Showroom", "Trung tâm thương mại"],
      phongCach: ["Hiện đại", "Tân cổ điển", "Cổ điển", "Indochine", "Minimalist", "Industrial", "Scandinavian", "Japandi", "Mediterranean", "Luxury"],
      boiCanh: BOI_CANH_LIST,
      anhSang: ANH_SANG_LIST
    },
    "Nội thất": {
      congTrinh: ["Phòng khách", "Phòng ngủ", "Phòng bếp", "Phòng tắm", "Phòng làm việc", "Phòng trẻ em", "Sảnh", "Phòng ăn", "Tầng hầm"],
      phongCach: ["Hiện đại", "Tân cổ điển", "Indochine", "Minimalist", "Industrial", "Scandinavian", "Japandi", "Bohemian", "Luxury", "Wabi-sabi"],
      anhSang: ANH_SANG_NOI_THAT_LIST
      // Không có boiCanh - tab Nội thất bỏ Bối cảnh
    },
    "Quy hoạch": {
      congTrinh: ["Khu đô thị", "Khu công nghiệp", "Khu dân cư", "Khu nghỉ dưỡng", "Trung tâm thành phố", "Khu phức hợp", "Khu sinh thái"],
      phongCach: ["Hiện đại", "Sinh thái", "Bền vững", "Thông minh", "Truyền thống", "Châu Âu", "Á Đông"],
      boiCanh: BOI_CANH_QH_LIST,
      anhSang: ANH_SANG_QH_LIST,
      gocCamera: GOC_CAMERA_QH_LIST
    },
    "Mặt bằng": {
      // Tab Mặt bằng có 2 dropdown đặc biệt: Đổ màu + Mặt bằng 3D
      doMau: DOMAU_LIST,
      matBang3D: MATBANG3D_LIST
    },
    "Góc camera": {
      // Tab Góc camera có 2 dropdown riêng: Kiến trúc và Nội thất
      kienTruc: KIEN_TRUC_GC_LIST,
      noiThatGc: NOI_THAT_GC_LIST
    },
    "Chỉnh sửa": {
      // Tab Chỉnh sửa: ảnh tải lên với chức năng vẽ vùng đỏ + prompt + mẫu lời nhắc
      // Không có select option nào khác
    },
    "Sáng tạo View": {
      // Tab Sáng tạo View: chỉ có ảnh chính + 9 prompt từ Gemini
      // Không có gì khác
    },
    "Content MKT": {
      // Tab Content MKT: ảnh tải lên + phân tích prompt + run prompt-only sang Flow (KHÔNG paste ảnh)
      // Không có select option nào khác
    }
  };

  // Mẫu lời nhắc riêng cho từng tab
  const PROMPT_TEMPLATES = {
    "Ngoại thất": [
      {
        label: "Biệt thự hiện đại 3 tầng (KĐT HN)",
        value: "Ảnh chụp kiến trúc thực tế biệt thự hiện đại 3 tầng. Hình khối tối giản, mái bằng đua rộng ốp trần gỗ sang trọng. Tầng trệt sử dụng đá ốp xám nhám kết hợp cổng gỗ nan ngang màu nâu trầm. Tầng hai đặc trưng bởi mảng tường trắng phẳng phối cùng hệ lam gỗ ngang lớn che nắng. Tầng ba vách kính kịch trần khung nhôm đen. Bối cảnh ngôi biệt thự nằm trong 1 khu đô thị cao cấp ở Hà Nội Việt Nam với 2 bên hông là khu đất trống với thảm cỏ xanh trồng cây nhiệt đới gọn gàng, phía trước là vỉa hè và đường giao thông sạch sẽ, có 1 người Việt Nam mặc đồ trắng đi nhanh qua trên vỉa hè tạo hiệu ứng blur nhẹ, (không có nhà hàng xóm). Trời âm u nhiều mây, ánh sáng trắng overcast không có nắng, bóng đổ nhẹ. Góc máy Wide Shot chính diện, ngang tầm"
      },
      {
        label: "Nhà phố hiện đại điêu khắc (mái ngói cam)",
        value: "Ảnh chụp kiến trúc thực tế của nhà phố hiện đại với hình khối kiến trúc điêu khắc táo bạo. Công trình gồm các khối vát chéo mạnh mẽ, tường sơn trắng mịn kết hợp mái dốc lợp mái ngói cam. Khối đế tầng trệt sơn hiệu ứng màu xám trung tính, hệ cửa kính lớn khung nhôm đen, lan can kính và trồng 1 số cây nhiệt đới và cây rủ nhẹ nhàng trên ban công. Bối cảnh ngã ba khu phố cao cấp yên tĩnh tại Việt Nam, vỉa hè lát đá granite tối màu, điểm xuyết cây bàng Đài Loan và bụi cây nhiệt đới xanh mướt, không dây điện. Ánh sáng nắng sớm lúc 10h sáng trong trẻo, tạo bóng đổ hình học sắc nét lên bề mặt tường, làm nổi bật sự tương phản vật liệu, bầu trời xanh không có mây, bức ảnh có chiều sâu. Camera tiêu cự 24mm, khẩu độ f/8 cho độ chi tiết cực cao và cảm giác vững chãi"
      },
      {
        label: "Biệt thự Tân cổ điển kiểu Pháp",
        value: "Ảnh chụp thực tế biệt thự Tân cổ điển kiểu Pháp. Mặt tiền trắng sứ với hệ phào chỉ, hoa văn đắp nổi tinh xảo. Mái Mansard lợp ngói xanh đen sang trọng, cửa sổ tròn họa tiết Baroque độc đáo. Cửa chính gỗ tự nhiên chạm khắc cầu kỳ, lan can sắt mỹ thuật uốn lượn đen và vàng. Bậc tam cấp đá marble trắng, chân tường ốp đá xám thô mộc. Bối cảnh sân vườn biệt thự tại Việt Nam xanh mát, sân lát đá tự nhiên sạch sẽ, xung quanh trồng cây bụi thấp và cây lá rộng nhiệt đới xanh mướt. Ánh sáng nắng sớm lúc 9h sáng trong trẻo, tạo độ tương phản rõ nét giữa mảng tường trắng và mái đen, làm nổi bật hình khối. Góc nhìn chính diện, tiêu cự 24mm, f/8, ISO 100. Giữ nguyên chi tiết gốc ảnh tải lên"
      }
    ],
    "Nội thất": [
      {
        label: "Phòng khách hiện đại vách nan gỗ sồi",
        value: "Ảnh chụp thực tế view nhìn chính diện phòng khách hiện đại. Điểm nhấn vách ngăn nan gỗ sồi ghi trắng kết hợp tấm Acrylic trắng mờ và hộc tủ gỗ vân sâu, bên cạnh là tủ gỗ sồi ghi trắng. Sàn gỗ óc chó nâu đậm vân tự nhiên. Kệ TV màu trắng bo cong, sau kệ TV là hệ tường ốp gỗ màu kem có hệ lam dọc và mặt phẳng, bàn trà đá marble, bàn bếp mặt bàn bằng gỗ, chân bằng kim loại mạ vàng inox có họa tiết chấm nhẹ, cửa sổ kính view nhìn ra thành phố. Ánh sáng ban ngày dịu nhẹ chiếu qua cửa sổ, bên ngoài trời overcast, ánh đèn trần kết hợp đèn tự nhiên ấm áp. Góc máy Wide Shot 28mm, góc nhìn trực diện xuyên qua vách ngăn. Ảnh 8K, phong cách nhiếp ảnh kiến trúc, siêu thực"
      },
      {
        label: "Phòng ngủ Modern Oriental",
        value: "Ảnh chụp thực tế phòng ngủ Modern Oriental. Tủ áo sơn mờ màu kem, tay nắm đồng. Vách nan gỗ dọc gỗ nâu sồi sáng hơi vàng, gương tròn viền đồng sang trọng. Ga giường vải lanh, mền len dệt thô hiển thị rõ texture sợi vải. Sàn gỗ nâu sồi sáng hơi vàng lát xương cá. Tường sơn màu kem, trần hiện đại, rèm xuyên sáng, đồ nội thất gỗ nâu sồi sáng hơi vàng. Ánh sáng trắng từ bên ngoài chiếu vào sáng bừng không gian, không có ánh sáng nhân tạo, trời không có nắng, đèn tab đầu giường vàng nhấn nhẹ"
      }
    ],
    "Quy hoạch": [
      { label: "Phối cảnh tổng thể", value: "phối cảnh quy hoạch tổng thể, bird-eye view, render chi tiết toàn khu, photorealistic" },
      { label: "Mặt bằng quy hoạch", value: "mặt bằng tổng thể quy hoạch top-down view, thể hiện rõ phân khu chức năng, đường giao thông, cây xanh" },
      { label: "Phối cảnh từ trên cao 45°", value: "phối cảnh aerial view 45 độ, thấy rõ bố cục khu đô thị, công trình và mảng xanh" },
      { label: "Concept đô thị bền vững", value: "khu đô thị xanh bền vững, nhiều cây xanh, hồ điều hòa, kiến trúc hiện đại hài hòa thiên nhiên" },
      { label: "Concept ban đêm thắp sáng", value: "khu đô thị ban đêm, hệ thống chiếu sáng đường phố và công trình, không khí sống động" }
    ],
    "Mặt bằng": [
      { label: "Mặt bằng nội thất hoàn thiện", value: "mặt bằng nội thất hoàn thiện đầy đủ đồ đạc, thể hiện rõ bố cục từng phòng, vật liệu sàn, đồ nội thất chính xác tỉ lệ" },
      { label: "Mặt bằng kiến trúc tổng thể", value: "mặt bằng kiến trúc tổng thể với phân khu chức năng rõ ràng, ghi chú từng phòng, kích thước thực tế, line work chuẩn bản vẽ" },
      { label: "Mặt bằng concept thiết kế", value: "mặt bằng concept thiết kế nội thất, thể hiện ý đồ bố trí không gian, lưu thông và điểm nhấn, mood sang trọng" },
      { label: "Mặt bằng mood layout", value: "mặt bằng mood layout với hiệu ứng ánh sáng giả lập, đổ bóng nhẹ, mood photoreal cinematic" },
      { label: "Mặt bằng 1 căn hộ chung cư", value: "mặt bằng 1 căn hộ chung cư đầy đủ phòng khách, bếp, ăn, ngủ master, ngủ con, WC, ban công, logia, ghi chú diện tích" },
      { label: "Mặt bằng biệt thự", value: "mặt bằng biệt thự đầy đủ tầng trệt: garage, sảnh, phòng khách, bếp, sân vườn, WC khách; tầng trên: phòng ngủ master, phòng ngủ con, WC, ban công" },
      { label: "Mặt bằng nhà phố", value: "mặt bằng nhà phố hiện đại, mặt tiền hẹp dài, các tầng có phòng khách + bếp + ăn ở tầng trệt, phòng ngủ ở tầng 2-3, sân thượng có ban công và phơi đồ" }
    ],
    "Chỉnh sửa": [
      { label: "Cây xanh nhiệt đới", value: "cây xanh nhiệt đới (chuối, cau, dừa, cây bụi) trồng gọn gàng, lá xanh mướt tự nhiên" },
      { label: "Người đi bộ blur nhẹ", value: "1 người Việt Nam mặc đồ trắng đi qua, có hiệu ứng motion blur nhẹ do di chuyển nhanh" },
      { label: "Cổng gỗ nan ngang", value: "cổng gỗ nan ngang màu nâu trầm, kết hợp đá ốp xám nhám" },
      { label: "Vỉa hè đá granite", value: "vỉa hè lát đá granite tối màu sạch sẽ, không dây điện" },
      { label: "Sân vườn cỏ xanh", value: "thảm cỏ xanh mướt tự nhiên, có cây bụi nhiệt đới gọn gàng" },
      { label: "Hồ nước cảnh quan", value: "hồ nước nhỏ với mặt nước phẳng phản chiếu, có lan can hoặc bậc đá tự nhiên" },
      { label: "Mái ngói đỏ truyền thống", value: "mái ngói đỏ truyền thống Việt Nam, ngói âm dương, thợ lợp tay nghề cao" },
      { label: "Mái bằng hiện đại đua rộng", value: "mái bằng hiện đại đua rộng, ốp trần gỗ sang trọng, viền kim loại đen" },
      { label: "Cửa kính khung nhôm đen", value: "vách cửa kính kịch trần khung nhôm đen, kính trong suốt phản chiếu nhẹ" },
      { label: "Đèn led trang trí ấm", value: "hệ đèn led trang trí ánh sáng vàng ấm áp, hắt tường và viền kiến trúc" },
      { label: "Sàn gỗ óc chó", value: "sàn gỗ óc chó nâu đậm vân tự nhiên, lát thẳng hoặc xương cá" },
      { label: "Vách nan gỗ sồi", value: "vách nan gỗ sồi sáng hoặc ghi trắng, sắp xếp đứng đều nhau" },
      { label: "Bàn trà đá marble", value: "bàn trà mặt đá marble trắng vân xám, chân kim loại mạ vàng" }
    ],
    "Content MKT": [
      { label: "Bài đăng Facebook ngắn (3-5 dòng)", value: "viết bài đăng Facebook ngắn 3-5 dòng, có hook mạnh ở đầu, kết bằng CTA rõ ràng, tone thân thiện gần gũi" },
      { label: "Bài đăng Facebook dài (storytelling)", value: "viết bài đăng Facebook dài theo storytelling: mở bằng câu chuyện - vấn đề - giải pháp - CTA, cảm xúc thật, gợi tương tác" },
      { label: "Caption Instagram trendy", value: "viết caption Instagram trendy ngắn gọn, có emoji phù hợp, hashtag liên quan, mood trẻ trung sang trọng" },
      { label: "Tiêu đề bài viết SEO", value: "viết 5 tiêu đề bài viết SEO hấp dẫn, dưới 60 ký tự, có từ khóa chính, gây tò mò" },
      { label: "Mô tả sản phẩm bán hàng", value: "viết mô tả sản phẩm bán hàng ngắn gọn, nhấn mạnh lợi ích cụ thể, USP nổi bật, có CTA" },
      { label: "Kịch bản TikTok 15-30s", value: "viết kịch bản video TikTok 15-30 giây: hook 3s đầu - nội dung chính - CTA cuối, hợp xu hướng" },
      { label: "Email marketing", value: "viết email marketing có subject line hấp dẫn, mở thân mật, nội dung ngắn gọn có giá trị, CTA rõ ràng" },
      { label: "Bài blog 500-700 từ", value: "viết bài blog 500-700 từ về chủ đề liên quan, có mở bài thu hút, 2-3 điểm chính, kết bài kêu gọi hành động" }
    ]
  };

  const RUN_COUNTS = ["x1", "x2", "x4", "x6", "x10"];

  // ==================== GEMINI - PROMPT MẪU ẨN ====================
  const IMPROVE_PROMPTS = {
    "Ngoại thất": `Bạn là kiến trúc sư + nhiếp ảnh gia kiến trúc chuyên nghiệp. Hãy phân tích ảnh kiến trúc ngoại thất được cung cấp và viết lại prompt tiếng Việt thật chi tiết để AI gen ảnh photorealistic 8K.

Prompt hiện tại của người dùng (làm gợi ý, có thể giữ hoặc bỏ):
"{{USER_PROMPT}}"

Yêu cầu prompt mới phải bao gồm đầy đủ:
- Số tầng, hình khối kiến trúc, phong cách (hiện đại / tân cổ điển / Indochine...)
- Vật liệu hoàn thiện chi tiết (đá ốp gì, gỗ gì, kính, sơn, kim loại...) cho từng tầng / từng mảng
- Màu sắc cụ thể của vật liệu
- Mái (bằng / dốc / Mansard / ngói gì), cửa chính, cửa sổ, lan can, cổng, sân vườn
- Bối cảnh xung quanh (đường phố Việt Nam / vỉa hè / cây xanh nhiệt đới / nhà hàng xóm hoặc đất trống / không có dây điện)
- Có thể thêm 1 người Việt mặc đồ trắng đi qua tạo motion blur nhẹ
- Ánh sáng cụ thể (giờ trong ngày, hướng nắng, bầu trời, bóng đổ)
- Góc máy + tiêu cự lens + khẩu độ (vd: chính diện 24mm f/8, hoặc 3/4 từ bên trái 35mm)
- Kết thúc bằng "Giữ nguyên chi tiết gốc ảnh tải lên"

Trả về DUY NHẤT đoạn prompt hoàn chỉnh, không giải thích, không dùng markdown, không xuống dòng nhiều.`,

    "Nội thất": `Bạn là chuyên gia thiết kế nội thất + nhiếp ảnh nội thất tạp chí kiến trúc. Hãy phân tích ảnh nội thất được cung cấp và viết lại prompt tiếng Việt thật chi tiết để AI gen ảnh photorealistic 8K.

Prompt hiện tại của người dùng (làm gợi ý, có thể giữ hoặc bỏ):
"{{USER_PROMPT}}"

Yêu cầu prompt mới phải bao gồm đầy đủ:
- Tên phòng (phòng khách / ngủ / bếp / tắm...) và phong cách (hiện đại / Modern Oriental / Indochine / Japandi / Minimalist...)
- Sàn (vật liệu, màu, kiểu lát xương cá / thẳng)
- Tường (sơn màu gì / ốp vật liệu gì / vách nan gỗ / hệ lam dọc-ngang)
- Trần và hệ đèn (đèn trần, đèn hắt, đèn trang trí, đèn tab đầu giường)
- Đồ nội thất chính (giường / sofa / kệ TV / tủ / bàn trà / bàn ăn) - vật liệu + màu cụ thể
- Vật trang trí (gương, tranh, cây xanh, gối, ga giường, rèm)
- Cửa sổ, view ra ngoài, ánh sáng tự nhiên kết hợp ánh sáng nhân tạo
- Mood không gian (ấm áp / sang trọng / thư giãn / cinematic)
- Góc máy + tiêu cự lens (Wide Shot 28mm trực diện / 45° từ cửa / eye-level 1.2m...)
- Kết thúc bằng "Ảnh 8K, phong cách nhiếp ảnh kiến trúc, siêu thực"

Trả về DUY NHẤT đoạn prompt hoàn chỉnh, không giải thích, không dùng markdown, không xuống dòng nhiều.`,

    "Quy hoạch": `Bạn là chuyên gia quy hoạch đô thị + nhiếp ảnh aerial. Hãy phân tích ảnh quy hoạch được cung cấp và viết lại prompt tiếng Việt thật chi tiết để AI gen ảnh photorealistic.

Prompt hiện tại của người dùng (làm gợi ý, có thể giữ hoặc bỏ):
"{{USER_PROMPT}}"

Yêu cầu prompt mới phải bao gồm đầy đủ:
- Loại khu (đô thị mới / sinh thái / phức hợp / nghỉ dưỡng / công nghiệp)
- Bố cục phân khu chức năng (nhà phố / biệt thự / chung cư / shophouse / công viên / trường học / TTTM)
- Hệ thống giao thông (trục chính / nội khu / vỉa hè / quảng trường)
- Mảng xanh (công viên trung tâm / hồ điều hòa / dải xanh / cây nhiệt đới)
- Công trình điểm nhấn nếu có (tòa cao tầng / clubhouse / đền chùa)
- Bối cảnh địa hình (ven biển / ven sông / đồi núi / đồng bằng / trung tâm thành phố)
- Ánh sáng + thời điểm (ban ngày trong xanh / sáng sớm sương nhẹ / hoàng hôn vàng cam / blue hour + đèn / ban đêm)
- Góc nhìn cụ thể (top-down 2D mặt bằng / bird-eye 45° / aerial drone cao / phối cảnh ngang tầm)
- Chất lượng render photorealistic 8K

Trả về DUY NHẤT đoạn prompt hoàn chỉnh, không giải thích, không dùng markdown, không xuống dòng nhiều.`,

    "Mặt bằng": `Bạn là kiến trúc sư + chuyên gia render mặt bằng kiến trúc. Hãy phân tích ảnh mặt bằng được cung cấp và viết lại prompt tiếng Việt thật chi tiết để AI gen ra mặt bằng đẹp, rõ ràng, có thể trình bày khách hàng.

Prompt hiện tại của người dùng (làm gợi ý, có thể giữ hoặc bỏ):
"{{USER_PROMPT}}"

Yêu cầu prompt mới phải bao gồm đầy đủ:
- Loại mặt bằng (căn hộ / biệt thự / nhà phố / shophouse / văn phòng / quán)
- Phân khu chức năng từng phòng (phòng khách / bếp / ăn / ngủ master / ngủ con / WC / ban công / sân vườn) kèm vị trí
- Diện tích từng phòng nếu có thể đoán
- Vật liệu sàn (gỗ / gạch / đá), tường, đồ nội thất chính
- Phong cách trình bày (2D top-down / 3D isometric / 3D bird-eye 45° / axonometric cắt lớp / có cắt nóc)
- Tone đổ màu (xám hiện đại / pastel / watercolor / blueprint / màu phân khu chức năng)
- Có ghi chú tên phòng + kích thước rõ ràng
- Line work mảnh và sắc, render chất lượng cao 8K

Trả về DUY NHẤT đoạn prompt hoàn chỉnh, không giải thích, không dùng markdown, không xuống dòng nhiều.`,

    "Content MKT": `Bạn là chuyên gia content marketing chuyên viết bài cho các thương hiệu kiến trúc, nội thất, bất động sản tại Việt Nam. Hãy phân tích ảnh được cung cấp (sản phẩm / công trình / không gian) và viết ra 1 prompt tiếng Việt chi tiết để AI tạo content marketing.

Prompt hiện tại của người dùng (làm gợi ý, có thể giữ hoặc bỏ):
"{{USER_PROMPT}}"

Yêu cầu prompt mới phải bao gồm đầy đủ:
- Mục tiêu của content (giới thiệu sản phẩm / quảng bá thương hiệu / kêu gọi mua / chia sẻ kiến thức / xây dựng câu chuyện thương hiệu)
- Đối tượng khách hàng mục tiêu (chủ nhà / chủ đầu tư / nhà đầu tư bất động sản / vợ chồng trẻ...)
- Loại content (bài đăng Facebook / caption Instagram / kịch bản video TikTok / email marketing / bài blog SEO)
- Tone of voice (thân thiện / chuyên nghiệp / sang trọng / trẻ trung / cảm xúc)
- Yếu tố nổi bật cần highlight từ ảnh (vật liệu cao cấp / phong cách thiết kế / không gian / chi tiết tinh tế / câu chuyện đằng sau)
- Có CTA (Call To Action) cụ thể
- Độ dài mong muốn

Trả về DUY NHẤT đoạn prompt hoàn chỉnh, không giải thích, không dùng markdown, không xuống dòng nhiều.`
  };


  // ==================== STATE ====================
  let state = {
    activeTab: "Ngoại thất",
    mainImage: null,
    refImage: null,
    prompt: "ảnh chụp thực tế",
    congTrinh: "", phongCach: "", boiCanh: "", anhSang: "", template: "", gocCamera: "", kienTruc: "", noiThatGc: "",
    doMau: "", matBang3D: "",
    runCount: "x4",
    collapsed: false,
    creativePrompts: [],   // Mảng các object {label, value, checked}
  };

  let basePrompt = "ảnh chụp thực tế";
  const slotValues = { congTrinh: "", phongCach: "", boiCanh: "", anhSang: "", template: "", gocCamera: "", kienTruc: "", noiThatGc: "", doMau: "", matBang3D: "" };

  // ==================== UTILS ====================
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  function toast(msg, type) {
    document.querySelectorAll(".aic-toast").forEach(t => t.remove());
    const t = document.createElement("div");
    t.className = "aic-toast " + (type || "info");
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 3500);
  }

  function fileToDataURL(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = reject;
      r.readAsDataURL(file);
    });
  }

  async function dataUrlToFile(dataUrl, filename) {
    const res = await fetch(dataUrl);
    const blob = await res.blob();
    const ext = (blob.type.split("/")[1] || "png").replace("jpeg", "jpg");
    const name = filename || ("image_" + Date.now() + "." + ext);
    return new File([blob], name, { type: blob.type });
  }

  async function waitFor(fn, timeout = 5000, interval = 100) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try {
        const r = fn();
        if (r) return r;
      } catch {}
      await sleep(interval);
    }
    return null;
  }

  function isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    return true;
  }

  function isInsideExtension(el) {
    return el && el.closest && el.closest("#aicomplex-root");
  }

  // ==================== CDP TRUSTED CLICK (attach-once) ====================
  // Google Flow kiểm tra event.isTrusted trên nút submit + detect giả lập keyboard → đen màn hình.
  // KHÔNG dùng el.click() (isTrusted=false) hay pressEnter (bị detect automation).
  // Giải pháp DUY NHẤT: chrome.debugger Input.dispatchMouseEvent → isTrusted:true.
  //
  // Flow:
  //   1. cdpAttach()  — gọi 1 lần trước khi bắt đầu run
  //   2. cdpTrustedClick(el) — mỗi lần cần click nút submit/re-use
  //   3. cdpDetach()  — gọi sau khi run xong

  let _cdpAttached = false;

  async function cdpAttach() {
    try {
      const response = await chrome.runtime.sendMessage({ action: "CDP_ATTACH" });
      if (response && response.ok) {
        _cdpAttached = true;
        console.log("[AICOMPLEX] CDP debugger đã attach thành công");
        return true;
      }
      console.error("[AICOMPLEX] CDP attach thất bại:", response && response.error);
      return false;
    } catch (e) {
      console.error("[AICOMPLEX] CDP attach error:", e.message);
      return false;
    }
  }

  async function cdpDetach() {
    _cdpAttached = false;
    try {
      await chrome.runtime.sendMessage({ action: "CDP_DETACH" });
      console.log("[AICOMPLEX] CDP debugger đã detach");
    } catch (e) {
      // Không sao nếu đã detach
    }
  }

  async function cdpTrustedClick(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;

    const x = Math.round(r.left + r.width / 2);
    const y = Math.round(r.top + r.height / 2);

    try {
      const response = await chrome.runtime.sendMessage({
        action: "CDP_TRUSTED_CLICK",
        x: x,
        y: y
      });
      if (response && response.ok) {
        console.log(`[AICOMPLEX] CDP trusted click OK tại (${x}, ${y})`);
        return true;
      }
      console.error("[AICOMPLEX] CDP trusted click thất bại:", response && response.error);
      return false;
    } catch (e) {
      console.error("[AICOMPLEX] CDP trusted click error:", e.message);
      return false;
    }
  }

  // CDP trusted hover — dùng debugger mouseMoved để trigger hover (isTrusted:true)
  // Cần thiết vì Flow chỉ hiện nút re-use khi hover thật vào ảnh
  async function cdpTrustedHover(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;

    const x = Math.round(r.left + r.width / 2);
    const y = Math.round(r.top + r.height / 2);

    try {
      const response = await chrome.runtime.sendMessage({
        action: "CDP_TRUSTED_CLICK",  // reuse same handler, chỉ gửi mouseMoved
        x: x,
        y: y,
        hoverOnly: true
      });
      return response && response.ok;
    } catch (e) {
      return false;
    }
  }

  // Click nút submit Flow — CHỈ dùng CDP, KHÔNG fallback Enter/el.click()
  async function clickSubmit() {
    const runBtn = findFlowRunButton();
    if (!runBtn) {
      console.error("[AICOMPLEX] Không tìm thấy nút submit Flow");
      toast("⚠️ Không tìm thấy nút Generate trên Flow", "error");
      return false;
    }

    // Scroll nút vào view (phòng trường hợp bị che)
    try { runBtn.scrollIntoView({ behavior: "instant", block: "nearest" }); } catch {}
    await sleep(150);

    console.log("[AICOMPLEX] Click nút submit Flow bằng CDP trusted click");
    const ok = await cdpTrustedClick(runBtn);
    if (!ok) {
      toast("⚠️ CDP click thất bại — kiểm tra debugger đã được cho phép", "error");
      return false;
    }
    await sleep(300);
    return true;
  }

  // ==================== UI BUILD ====================
  function buildUI() {
    const root = document.createElement("div");
    root.id = "aicomplex-root";
    root.innerHTML = `
      <div class="aic-mini-icon">AC</div>
      <div class="aic-header">
        <div class="aic-header-center">
          <div class="aic-logo">AICOMPLEX</div>
          <div class="aic-header-credit">Phát triển bởi AIAI Studio</div>
          <div class="aic-header-contact">Nhóm Zalo: <a href="https://zalo.me/g/nrlvvvxyjiyryjbpoq1f" target="_blank" class="aic-zalo-link">https://zalo.me/g/nrlvvvxyjiyryjbpoq1f</a></div>
          <div class="aic-header-contact" style="font-size:11px;color:#ffb347;margin-top:2px;">📞 Học AI chuyên sâu đồng bộ view render liên hệ 0387414593</div>
        </div>
        <div class="aic-header-actions">
          <button class="aic-icon-btn aic-donate-btn" id="aic-donate" title="Ủng hộ dev ☕">💖</button>
          <button class="aic-icon-btn" id="aic-min" title="Thu nhỏ">−</button>
        </div>
      </div>
      <div class="aic-body">
        <div class="aic-tabs" id="aic-tabs"></div>
        <div class="aic-subtabs" id="aic-subtabs"></div>
        <div class="aic-upload-row" id="aic-upload-row-normal">
          <div class="aic-upload-block">
            <label>Ảnh tải lên <span class="aic-required">*</span></label>
            <div class="aic-upload-area" id="aic-upload-main">
              <div class="aic-upload-title">Ảnh chính</div>
              <div class="aic-upload-formats">PNG, JPG, WEBP</div>
            </div>
          </div>
          <div class="aic-upload-block">
            <label>Tham chiếu <span class="aic-optional">(tùy chọn)</span></label>
            <div class="aic-upload-area" id="aic-upload-ref">
              <div class="aic-upload-title">Style / Mood</div>
              <div class="aic-upload-formats">PNG, JPG, WEBP</div>
            </div>
          </div>
        </div>
        <div class="aic-prompt-section">
          <div class="aic-prompt-header">
            <span class="aic-label">Prompt</span>
            <span class="aic-auto-badge">Tự động cập nhật</span>
          </div>
          <textarea class="aic-prompt-input" id="aic-prompt" placeholder="ảnh chụp thực tế">ảnh chụp thực tế</textarea>
          <button class="aic-improve-btn" id="aic-improve" style="display:none">
            <span class="aic-improve-icon">✨</span>
            <span class="aic-improve-text">Cải thiện prompt</span>
          </button>
        </div>

        <!-- Khu vực Sáng tạo View - chỉ hiện khi tab Sáng tạo View active -->
        <div class="aic-creative-section" id="aic-creative-section" style="display:none">
          <button class="aic-creative-gen-btn" id="aic-creative-gen">
            <span>✨</span>
            <span>Tạo prompt sáng tạo</span>
          </button>
          <div class="aic-creative-list" id="aic-creative-list"></div>
        </div>

        <div class="aic-selects-grid">
          <div class="aic-select-block"><label>Công trình</label><select class="aic-select" id="aic-congtrinh"></select></div>
          <div class="aic-select-block"><label>Phong cách</label><select class="aic-select" id="aic-phongcach"></select></div>
          <div class="aic-select-block"><label>Bối cảnh</label><select class="aic-select" id="aic-boicanh"></select></div>
          <div class="aic-select-block"><label>Ánh sáng</label><select class="aic-select" id="aic-anhsang"></select></div>
          <div class="aic-select-block full" id="aic-goccamera-block" style="display:none"><label>Góc camera</label><select class="aic-select" id="aic-goccamera"></select></div>
          <div class="aic-select-block full" id="aic-kientruc-block" style="display:none"><label>Kiến trúc</label><select class="aic-select" id="aic-kientruc"></select></div>
          <div class="aic-select-block full" id="aic-noithatgc-block" style="display:none"><label>Nội thất</label><select class="aic-select" id="aic-noithatgc"></select></div>
          <div class="aic-select-block full" id="aic-domau-block" style="display:none"><label>Prompt đổ màu mặt bằng</label><select class="aic-select" id="aic-domau"></select></div>
          <div class="aic-select-block full" id="aic-matbang3d-block" style="display:none"><label>Mặt bằng 3D</label><select class="aic-select" id="aic-matbang3d"></select></div>
          <div class="aic-select-block full" id="aic-template-block"><label>Mẫu lời nhắc</label><select class="aic-select" id="aic-template"></select></div>
        </div>
        <div class="aic-config-box">
          <div class="aic-config-row">
            <div class="aic-select-block full"><label>Số lượt run</label><select class="aic-select" id="aic-runcount"></select></div>
          </div>
        </div>
        <button class="aic-action primary" id="aic-run">
          <div class="aic-action-num">▶</div>
          <div class="aic-action-text">
            <div class="aic-action-title">Run AI</div>
            <div class="aic-action-sub">Tự động load + chạy theo số lượt đã chọn</div>
          </div>
          <div class="aic-action-arrow">▶</div>
        </button>

        <!-- Upscale 4K Section -->
        <div class="aic-upscale-section" id="aic-upscale-section" style="display:none">
          <div class="aic-upload-block">
            <label>Ảnh cần Upscale 4K</label>
            <div class="aic-upload-area" id="aic-upload-upscale">
              <div class="aic-upload-title">Kéo thả hoặc click để chọn ảnh</div>
              <div class="aic-upload-formats">PNG, JPG, WEBP</div>
            </div>
          </div>
          <button class="aic-action primary" id="aic-upscale-btn" style="margin-top:10px">
            <div class="aic-action-num">🔍</div>
            <div class="aic-action-text">
              <div class="aic-action-title">Upscale 4K</div>
              <div class="aic-action-sub">Mở trang upscale AI chất lượng cao</div>
            </div>
            <div class="aic-action-arrow">→</div>
          </button>
        </div>
      </div>
    `;
    document.body.appendChild(root);
    return root;
  }

  function fillSelect(sel, items, current, placeholder) {
    sel.innerHTML = "";
    if (placeholder !== false) {
      const p = document.createElement("option");
      p.value = "";
      p.textContent = placeholder || "-- Chọn --";
      sel.appendChild(p);
    }
    items.forEach(it => {
      const o = document.createElement("option");
      if (typeof it === "object") { o.value = it.value; o.textContent = it.label; }
      else { o.value = it; o.textContent = it; }
      sel.appendChild(o);
    });
    if (current != null) sel.value = current;
  }

  // Helper: show/hide select block và reset slot value nếu ẩn
  function toggleSelectBlock(selId, items, slotKey, label, placeholder) {
    const block = $(`#${selId}`).closest(".aic-select-block");
    if (items) {
      block.style.display = "";
      // Đổi label nếu có
      if (label) {
        const lblEl = block.querySelector("label");
        if (lblEl) lblEl.textContent = label;
      }
      fillSelect($(`#${selId}`), items, "", placeholder);
    } else {
      block.style.display = "none";
      $(`#${selId}`).value = "";
      slotValues[slotKey] = "";
      state[slotKey] = "";
    }
  }

  function refreshOptionsForTab(tabName) {
    const opt = OPTIONS[tabName];
    if (!opt) return;

    // Công trình: ẩn nếu tab không có. Đổi label thành "Phòng" cho Nội thất
    const labelCongTrinh = (tabName === "Nội thất") ? "Phòng" : "Công trình";
    toggleSelectBlock("aic-congtrinh", opt.congTrinh, "congTrinh",
      labelCongTrinh, `-- Chọn ${labelCongTrinh.toLowerCase()} --`);

    // Phong cách: ẩn nếu tab không có
    toggleSelectBlock("aic-phongcach", opt.phongCach, "phongCach",
      "Phong cách", "-- Chọn phong cách --");

    // Bối cảnh: ẩn nếu tab không có
    toggleSelectBlock("aic-boicanh", opt.boiCanh, "boiCanh",
      "Bối cảnh", "-- Chọn bối cảnh --");

    // Ánh sáng: ẩn nếu tab không có
    toggleSelectBlock("aic-anhsang", opt.anhSang, "anhSang",
      "Ánh sáng", "-- Chọn ánh sáng --");

    // Góc camera: chỉ hiện khi tab có gocCamera (Quy hoạch)
    const gcBlock = $("#aic-goccamera-block");
    if (opt.gocCamera) {
      gcBlock.style.display = "";
      fillSelect($("#aic-goccamera"), opt.gocCamera, "", "-- Chọn góc camera --");
    } else {
      gcBlock.style.display = "none";
      $("#aic-goccamera").value = "";
      slotValues.gocCamera = "";
      state.gocCamera = "";
    }

    // Kiến trúc (chỉ tab Góc camera)
    const ktBlock = $("#aic-kientruc-block");
    if (opt.kienTruc) {
      ktBlock.style.display = "";
      fillSelect($("#aic-kientruc"), opt.kienTruc, "", "-- Chọn góc kiến trúc --");
    } else {
      ktBlock.style.display = "none";
      $("#aic-kientruc").value = "";
      slotValues.kienTruc = "";
      state.kienTruc = "";
    }

    // Nội thất (chỉ tab Góc camera)
    const ntgBlock = $("#aic-noithatgc-block");
    if (opt.noiThatGc) {
      ntgBlock.style.display = "";
      fillSelect($("#aic-noithatgc"), opt.noiThatGc, "", "-- Chọn góc nội thất --");
    } else {
      ntgBlock.style.display = "none";
      $("#aic-noithatgc").value = "";
      slotValues.noiThatGc = "";
      state.noiThatGc = "";
    }

    // Đổ màu (chỉ tab Mặt bằng)
    const dmBlock = $("#aic-domau-block");
    if (opt.doMau) {
      dmBlock.style.display = "";
      fillSelect($("#aic-domau"), opt.doMau, "", "-- Chọn kiểu đổ màu --");
    } else {
      dmBlock.style.display = "none";
      $("#aic-domau").value = "";
      slotValues.doMau = "";
      state.doMau = "";
    }

    // Mặt bằng 3D (chỉ tab Mặt bằng)
    const mb3dBlock = $("#aic-matbang3d-block");
    if (opt.matBang3D) {
      mb3dBlock.style.display = "";
      fillSelect($("#aic-matbang3d"), opt.matBang3D, "", "-- Chọn dạng trình bày --");
    } else {
      mb3dBlock.style.display = "none";
      $("#aic-matbang3d").value = "";
      slotValues.matBang3D = "";
      state.matBang3D = "";
    }

    // Mẫu lời nhắc: ẩn nếu tab không có (tab Góc camera bỏ Mẫu lời nhắc, có Kiến trúc/Nội thất thay thế)
    const templates = PROMPT_TEMPLATES[tabName];
    const tplBlock = $("#aic-template-block");
    if (templates && templates.length > 0) {
      tplBlock.style.display = "";
      fillSelect($("#aic-template"), templates, "", "-- Chọn mẫu lời nhắc --");
    } else {
      tplBlock.style.display = "none";
      $("#aic-template").value = "";
      slotValues.template = "";
      state.template = "";
    }
  }

  // Cấu trúc nhóm tab: tab chính → sub-tabs
  // name = key nội bộ (dùng để check logic), label = chữ hiển thị
  const TAB_GROUPS = [
    { name: "Render", label: "Render", subs: ["Ngoại thất", "Nội thất", "Quy hoạch", "Mặt bằng"] },
    { name: "Camera", label: "Camera", subs: ["Góc camera", "Sáng tạo View"] },
    { name: "Content", label: "Content", subs: ["Content MKT"] },
    { name: "Chỉnh sửa", label: "Edit", subs: ["Chỉnh sửa"] },
    { name: "Upscale", label: "Upscale 4K", subs: ["Upscale 4K"] }
  ];

  // Tìm group cha của 1 sub-tab
  function findParentGroup(subTabName) {
    for (const g of TAB_GROUPS) {
      if (g.subs.includes(subTabName)) return g;
    }
    return null;
  }

  // Khi click sub-tab thực sự đổi tab nội dung
  function selectSubTab(name) {
    state.activeTab = name;
    slotValues.congTrinh = slotValues.phongCach = slotValues.boiCanh = slotValues.anhSang = slotValues.template = slotValues.gocCamera = slotValues.kienTruc = slotValues.noiThatGc = slotValues.doMau = slotValues.matBang3D = "";
    state.congTrinh = state.phongCach = state.boiCanh = state.anhSang = state.template = state.gocCamera = state.kienTruc = state.noiThatGc = state.doMau = state.matBang3D = "";
    if (name === "Chỉnh sửa") {
      basePrompt = "chỉnh vùng bôi đỏ thành";
    } else {
      basePrompt = "ảnh chụp thực tế";
    }
    refreshOptionsForTab(name);
    rebuildPrompt();
    renderUploadPreview($("#aic-upload-main"), "main");
    renderUploadPreview($("#aic-upload-ref"), "ref");
    toggleImproveBtn(name);
    toggleCreativeSection(name);
    toggleRefUploadByTab(name);
    togglePromptSectionByTab(name);
    toggleUpscaleSection(name);
    // Update active class trên sub-tabs
    $$(".aic-subtab").forEach(x => x.classList.toggle("active", x.dataset.sub === name));
  }

  // Build hàng 2: sub-tabs cho group đang chọn
  function buildSubTabs(groupName) {
    const wrap = $("#aic-subtabs");
    if (!wrap) return;
    wrap.innerHTML = "";
    const group = TAB_GROUPS.find(g => g.name === groupName);
    if (!group) {
      wrap.style.display = "none";
      return;
    }
    // Nếu group chỉ có 1 sub trùng tên với group → không cần hiện hàng sub (Content, Chỉnh sửa)
    if (group.subs.length === 1) {
      wrap.style.display = "none";
      // Auto select sub đó
      selectSubTab(group.subs[0]);
      return;
    }
    wrap.style.display = "";
    group.subs.forEach(subName => {
      const b = document.createElement("button");
      b.className = "aic-subtab" + (subName === state.activeTab ? " active" : "");
      b.dataset.sub = subName;
      b.textContent = subName;
      b.addEventListener("click", () => {
        selectSubTab(subName);
      });
      wrap.appendChild(b);
    });
  }

  function buildTabs() {
    const wrap = $("#aic-tabs");
    wrap.innerHTML = "";
    // Xác định group active dựa trên tab đang chọn
    const parentGroup = findParentGroup(state.activeTab);
    const activeGroupName = parentGroup ? parentGroup.name : "Render";

    TAB_GROUPS.forEach(group => {
      const b = document.createElement("button");
      b.className = "aic-tab" + (group.name === activeGroupName ? " active" : "");
      b.textContent = group.label || group.name;
      b.addEventListener("click", () => {
        // Đổi active class cho tab chính
        $$(".aic-tab").forEach(x => x.classList.remove("active"));
        b.classList.add("active");
        // Build hàng sub
        buildSubTabs(group.name);
        // Nếu group có nhiều sub → tự động chọn sub đầu tiên (nếu chưa chọn sub trong group)
        if (group.subs.length > 1) {
          const stillInGroup = group.subs.includes(state.activeTab);
          if (!stillInGroup) {
            selectSubTab(group.subs[0]);
          }
        }
      });
      wrap.appendChild(b);
    });

    // Build hàng sub cho group đang active lần đầu
    buildSubTabs(activeGroupName);
  }

  function rebuildPrompt() {
    const parts = [];
    if (basePrompt.trim()) parts.push(basePrompt.trim());
    ["template", "congTrinh", "phongCach", "boiCanh", "anhSang", "gocCamera", "kienTruc", "noiThatGc", "doMau", "matBang3D"].forEach(k => {
      if (slotValues[k]) parts.push(slotValues[k]);
    });
    state.prompt = parts.join(", ");
    const ta = $("#aic-prompt");
    if (ta && document.activeElement !== ta) ta.value = state.prompt;
  }

  // ==================== UPLOAD HANDLERS (extension) ====================
  function attachUpload(area, slotName) {
    const pickFile = () => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "image/png,image/jpeg,image/jpg,image/webp";
      input.onchange = async () => {
        const f = input.files[0];
        if (!f) return;
        const dataUrl = await fileToDataURL(f);
        if (slotName === "main") state.mainImage = { dataUrl, name: f.name, type: f.type };
        else state.refImage = { dataUrl, name: f.name, type: f.type };
        renderUploadPreview(area, slotName);
      };
      input.click();
    };
    area.addEventListener("click", e => {
      if (e.target.classList.contains("aic-upload-clear")) return;
      pickFile();
    });
    area.addEventListener("dragover", e => { e.preventDefault(); area.style.borderColor = "#ff5722"; });
    area.addEventListener("dragleave", () => { area.style.borderColor = ""; });
    area.addEventListener("drop", async e => {
      e.preventDefault();
      area.style.borderColor = "";
      const f = e.dataTransfer.files[0];
      if (!f || !f.type.startsWith("image/")) return;
      const dataUrl = await fileToDataURL(f);
      if (slotName === "main") state.mainImage = { dataUrl, name: f.name, type: f.type };
      else state.refImage = { dataUrl, name: f.name, type: f.type };
      renderUploadPreview(area, slotName);
    });
  }

  function renderUploadPreview(area, slotName) {
    const img = slotName === "main" ? state.mainImage : state.refImage;
    if (!img) {
      area.classList.remove("has-image");
      area.innerHTML = slotName === "main"
        ? `<div class="aic-upload-title">Ảnh chính</div><div class="aic-upload-formats">PNG, JPG, WEBP</div>`
        : `<div class="aic-upload-title">Style / Mood</div><div class="aic-upload-formats">PNG, JPG, WEBP</div>`;
      return;
    }
    area.classList.add("has-image");

    // Nút Edit chỉ hiện khi tab hiện tại là "Chỉnh sửa"
    const editBtnHtml = (state.activeTab === "Chỉnh sửa")
      ? `<button class="aic-upload-edit" title="Vẽ vùng đỏ">✏️</button>`
      : "";

    area.innerHTML = `
      <img class="aic-upload-preview" src="${img.dataUrl}" alt="">
      ${editBtnHtml}
      <button class="aic-upload-clear" title="Xóa">×</button>
    `;

    area.querySelector(".aic-upload-clear").addEventListener("click", e => {
      e.stopPropagation();
      if (slotName === "main") state.mainImage = null; else state.refImage = null;
      renderUploadPreview(area, slotName);
    });

    const editBtn = area.querySelector(".aic-upload-edit");
    if (editBtn) {
      editBtn.addEventListener("click", e => {
        e.stopPropagation();
        openImageEditor(slotName);
      });
    }
  }



  // Giả lập gõ phím vào textarea của extension
  async function typeIntoExtTextarea(textarea, text) {
    textarea.focus();
    const proto = Object.getPrototypeOf(textarea);
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(textarea, "");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(50);

    let cur = "";
    const batchSize = 4;
    for (let i = 0; i < text.length; i += batchSize) {
      cur += text.substring(i, i + batchSize);
      setter.call(textarea, cur);
      textarea.dispatchEvent(new InputEvent("input", { bubbles: true, data: text.substring(i, i + batchSize), inputType: "insertText" }));
      await sleep(15);
    }
    textarea.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // URL Gem riêng cho từng tab
  const GEMINI_GEM_URLS = {
    "Ngoại thất": "https://gemini.google.com/gem/1pmFOoDZtO6kIxF4Tool1FcvN1qhn_ZPP?usp=sharing",
    "Nội thất": "https://gemini.google.com/gem/1UqTI4QrA0-xzNNi1FdnP5urb7QX6Toxk?usp=sharing",
    "Quy hoạch": "https://gemini.google.com/gem/1d0Utc05N4EBCAfFbyoF8fFCYDcuyR2aE?usp=sharing",
    "Mặt bằng": "https://gemini.google.com/gem/1d0Utc05N4EBCAfFbyoF8fFCYDcuyR2aE?usp=sharing",
    "Content MKT": "https://gemini.google.com/gem/19He0XUxgQoL7yg4H4FPgdptperjrCvs7?usp=sharing"
  };

  // URL Gem riêng cho tính năng Sáng tạo View (trả về list 9 prompt)
  const GEMINI_CREATIVE_GEM_URL = "https://gemini.google.com/gem/1fE4O178oPPJ1ntIE7vIuunML7AhBfXn-?usp=sharing";

  async function improvePromptWithGemini() {
    const tab = state.activeTab;
    if (!IMPROVE_PROMPTS[tab]) {
      toast("Tab này không hỗ trợ cải thiện prompt", "error");
      return;
    }
    if (!state.mainImage) {
      toast("Vui lòng tải ảnh chính trước!", "error");
      return;
    }

    const btn = $("#aic-improve");
    const originalHTML = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span class="aic-improve-icon">⏳</span><span class="aic-improve-text">Đang mở Gemini...</span>`;

    // Chọn URL Gem theo tab hiện tại
    const gemUrl = GEMINI_GEM_URLS[tab];
    if (!gemUrl) {
      toast("Tab này chưa được cấu hình link Gemini", "error");
      btn.disabled = false;
      btn.innerHTML = originalHTML;
      return;
    }

    // Lưu thông tin để content script trên Gemini có thể lấy
    try {
      await chrome.storage.local.set({
        aicImproveJob: {
          imageDataUrl: state.mainImage.dataUrl,
          imageName: state.mainImage.name || "image.png",
          imageType: state.mainImage.type || "image/png",
          gemUrl: gemUrl,
          panelTabUrl: location.href,
          basePromptMarker: basePrompt || "ảnh chụp", // marker để cắt response sạch
          createdAt: Date.now(),
          status: "pending"
        }
      });
    } catch (e) {
      console.error(e);
    }

    // Gửi message lên background để mở tab Gemini
    try {
      const response = await chrome.runtime.sendMessage({
        action: "openGeminiAndImprove",
        url: gemUrl
      });
      if (!response || !response.ok) {
        throw new Error("Không mở được tab Gemini");
      }
      btn.innerHTML = `<span class="aic-improve-icon">⏳</span><span class="aic-improve-text">Đang chờ Gemini phân tích...</span>`;
      // Sau đó kết quả sẽ được background trả về qua message "improveDone"
    } catch (e) {
      console.error(e);
      toast("Lỗi: " + e.message, "error");
      btn.disabled = false;
      btn.innerHTML = originalHTML;
    }
  }

  // Nhận kết quả từ background khi Gemini đã trả lời xong
  async function onImproveDone(text) {
    const btn = $("#aic-improve");
    if (!text || !text.trim()) {
      toast("Gemini không trả về kết quả", "error");
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = `<span class="aic-improve-icon">✨</span><span class="aic-improve-text">Cải thiện prompt</span>`;
      }
      return;
    }

    basePrompt = text.trim();
    slotValues.congTrinh = slotValues.phongCach = slotValues.boiCanh = slotValues.anhSang = slotValues.template = slotValues.gocCamera = slotValues.kienTruc = slotValues.noiThatGc = slotValues.doMau = slotValues.matBang3D = "";
    state.congTrinh = state.phongCach = state.boiCanh = state.anhSang = state.template = state.gocCamera = state.kienTruc = state.noiThatGc = state.doMau = state.matBang3D = "";
    ["aic-congtrinh", "aic-phongcach", "aic-boicanh", "aic-anhsang", "aic-template", "aic-goccamera", "aic-kientruc", "aic-noithatgc", "aic-domau", "aic-matbang3d"].forEach(id => {
      const el = $("#" + id);
      if (el) el.value = "";
    });
    state.prompt = text.trim();

    const ta = $("#aic-prompt");
    if (ta) await typeIntoExtTextarea(ta, text.trim());

    toast("✨ Đã cải thiện prompt!", "success");
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `<span class="aic-improve-icon">✨</span><span class="aic-improve-text">Cải thiện prompt</span>`;
    }

    // Xoá job khỏi storage
    try { await chrome.storage.local.remove("aicImproveJob"); } catch {}
  }

  async function onImproveError(errMsg) {
    toast("Lỗi Gemini: " + (errMsg || "không xác định"), "error");
    const btn = $("#aic-improve");
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `<span class="aic-improve-icon">✨</span><span class="aic-improve-text">Cải thiện prompt</span>`;
    }
    try { await chrome.storage.local.remove("aicImproveJob"); } catch {}
  }

  function toggleImproveBtn(tabName) {
    const btn = $("#aic-improve");
    if (!btn) return;
    btn.style.display = IMPROVE_PROMPTS[tabName] ? "" : "none";
    // Đổi label cho Content MKT thành "Phân tích Prompt"
    const textEl = btn.querySelector(".aic-improve-text");
    const iconEl = btn.querySelector(".aic-improve-icon");
    if (textEl && iconEl) {
      if (tabName === "Content MKT") {
        textEl.textContent = "Phân tích Prompt";
        iconEl.textContent = "🔍";
      } else {
        textEl.textContent = "Cải thiện prompt";
        iconEl.textContent = "✨";
      }
    }
  }

  // ==================== SÁNG TẠO VIEW - 9 PROMPT TỪ GEMINI ====================
  // Parse text Gemini trả về thành mảng prompt riêng
  function parseCreativePrompts(text) {
    if (!text) return [];
    const prompts = [];

    // Cleanup chung: bỏ markdown bold/italic
    let cleaned = text.replace(/\*\*/g, "").replace(/__/g, "");

    // Pattern 1: Đánh số "1." "2." ... ở đầu dòng
    let matches = cleaned.split(/\n\s*(?=\d{1,2}[\.\)]\s)/);
    if (matches.length >= 2) {
      for (const m of matches) {
        const cleanedM = m.replace(/^\s*\d{1,2}[\.\)]\s*/, "").trim();
        if (cleanedM.length > 20) prompts.push(cleanedM);
      }
      if (prompts.length >= 2) return prompts;
    }

    // Pattern 2: "Prompt 1:" / "Phương án 1:" / "View 1:"
    prompts.length = 0;
    matches = cleaned.split(/\n\s*(?=(?:Prompt|Phương\s*án|View|Câu\s*lệnh)\s*\d+\s*[:\.\)])/i);
    if (matches.length >= 2) {
      for (const m of matches) {
        const cleanedM = m.replace(/^(?:Prompt|Phương\s*án|View|Câu\s*lệnh)\s*\d+\s*[:\.\)]\s*/i, "").trim();
        if (cleanedM.length > 20) prompts.push(cleanedM);
      }
      if (prompts.length >= 2) return prompts;
    }

    // Pattern 3: Phân cách bằng dòng trống (paragraph)
    prompts.length = 0;
    matches = cleaned.split(/\n\s*\n+/);
    for (const m of matches) {
      const t = m.trim();
      if (t.length > 30) prompts.push(t);
    }
    if (prompts.length >= 2) return prompts;

    // Cuối: trả về 1 prompt duy nhất
    return [cleaned.trim()];
  }

  function renderCreativeList() {
    const list = $("#aic-creative-list");
    if (!list) return;
    list.innerHTML = "";

    if (!state.creativePrompts || state.creativePrompts.length === 0) {
      return;
    }

    // Header với check all
    const header = document.createElement("div");
    header.className = "aic-creative-header";
    const total = state.creativePrompts.length;
    const checked = state.creativePrompts.filter(p => p.checked).length;
    header.innerHTML = `
      <span class="aic-creative-count">📋 ${total} prompt — đã chọn <b>${checked}</b></span>
      <div class="aic-creative-actions">
        <button class="aic-creative-btn-small" id="aic-creative-checkall">Chọn tất cả</button>
        <button class="aic-creative-btn-small" id="aic-creative-uncheckall">Bỏ chọn</button>
        <button class="aic-creative-btn-small" id="aic-creative-clear">🗑 Xóa list</button>
      </div>
    `;
    list.appendChild(header);

    state.creativePrompts.forEach((p, idx) => {
      const card = document.createElement("div");
      card.className = "aic-creative-card" + (p.checked ? " checked" : "");
      // Tiêu đề ngắn
      const title = (p.value || "").substring(0, 50).replace(/\n/g, " ").trim();
      card.innerHTML = `
        <label class="aic-creative-label">
          <input type="checkbox" class="aic-creative-check" ${p.checked ? "checked" : ""}>
          <span class="aic-creative-num">${idx + 1}</span>
          <div class="aic-creative-body">
            <div class="aic-creative-title">${title}${p.value.length > 50 ? "..." : ""}</div>
            <div class="aic-creative-full">${p.value}</div>
          </div>
        </label>
      `;
      const checkInput = card.querySelector(".aic-creative-check");
      checkInput.addEventListener("change", () => {
        state.creativePrompts[idx].checked = checkInput.checked;
        renderCreativeList(); // re-render để update count
      });
      // Click vào card cũng toggle (tránh click vào checkbox 2 lần)
      card.querySelector(".aic-creative-body").addEventListener("click", e => {
        e.preventDefault();
        e.stopPropagation();
        state.creativePrompts[idx].checked = !state.creativePrompts[idx].checked;
        renderCreativeList();
      });
      list.appendChild(card);
    });

    // Bind action buttons
    const checkAll = $("#aic-creative-checkall");
    const uncheckAll = $("#aic-creative-uncheckall");
    const clearBtn = $("#aic-creative-clear");
    if (checkAll) checkAll.addEventListener("click", () => {
      state.creativePrompts.forEach(p => p.checked = true);
      renderCreativeList();
    });
    if (uncheckAll) uncheckAll.addEventListener("click", () => {
      state.creativePrompts.forEach(p => p.checked = false);
      renderCreativeList();
    });
    if (clearBtn) clearBtn.addEventListener("click", () => {
      state.creativePrompts = [];
      renderCreativeList();
    });
  }

  async function generateCreativePrompts() {
    if (!state.mainImage) {
      toast("Vui lòng tải ảnh chính trước!", "error");
      return;
    }

    const btn = $("#aic-creative-gen");
    const originalHTML = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span>⏳</span><span>Đang mở Gemini...</span>`;

    // Lưu thông tin job với mode "creative" để content script trên Gemini biết phải parse 9 prompt
    try {
      await chrome.storage.local.set({
        aicImproveJob: {
          mode: "creative", // ← phân biệt với mode improve
          imageDataUrl: state.mainImage.dataUrl,
          imageName: state.mainImage.name || "image.png",
          imageType: state.mainImage.type || "image/png",
          gemUrl: GEMINI_CREATIVE_GEM_URL,
          panelTabUrl: location.href,
          basePromptMarker: "ảnh chụp", // creative thường bắt đầu bằng "ảnh chụp"
          createdAt: Date.now(),
          status: "pending"
        }
      });
    } catch (e) {
      console.error(e);
    }

    try {
      const response = await chrome.runtime.sendMessage({
        action: "openGeminiAndImprove",
        url: GEMINI_CREATIVE_GEM_URL
      });
      if (!response || !response.ok) {
        throw new Error("Không mở được tab Gemini");
      }
      btn.innerHTML = `<span>⏳</span><span>Đang chờ Gemini tạo 9 prompt...</span>`;
    } catch (e) {
      console.error(e);
      toast("Lỗi: " + e.message, "error");
      btn.disabled = false;
      btn.innerHTML = originalHTML;
    }
  }

  async function onCreativeDone(text) {
    const btn = $("#aic-creative-gen");
    const restoreBtn = () => {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = `<span>✨</span><span>Tạo prompt sáng tạo</span>`;
      }
    };

    if (!text || !text.trim()) {
      toast("Gemini không trả về kết quả", "error");
      restoreBtn();
      return;
    }

    const prompts = parseCreativePrompts(text);
    if (!prompts.length) {
      toast("Không parse được prompt từ Gemini", "error");
      restoreBtn();
      return;
    }

    state.creativePrompts = prompts.map(v => ({
      value: v.trim(),
      checked: true // mặc định tick hết
    }));

    renderCreativeList();
    toast(`✨ Đã nhận ${prompts.length} prompt từ Gemini`, "success");
    restoreBtn();
    try { await chrome.storage.local.remove("aicImproveJob"); } catch {}
  }

  async function onCreativeError(errMsg) {
    toast("Lỗi Gemini: " + (errMsg || "không xác định"), "error");
    const btn = $("#aic-creative-gen");
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `<span>✨</span><span>Tạo prompt sáng tạo</span>`;
    }
    try { await chrome.storage.local.remove("aicImproveJob"); } catch {}
  }

  // Tab Sáng tạo View: ẩn ô upload Tham chiếu (chỉ có ảnh chính)
  function toggleRefUploadByTab(tabName) {
    const refBlock = $("#aic-upload-ref");
    if (!refBlock) return;
    const refContainer = refBlock.closest(".aic-upload-block");
    if (!refContainer) return;
    if (tabName === "Sáng tạo View" || tabName === "Content MKT") {
      refContainer.style.display = "none";
      if (state.refImage) {
        state.refImage = null;
        renderUploadPreview(refBlock, "ref");
      }
    } else {
      refContainer.style.display = "";
    }
  }

  // Tab Sáng tạo View: ẩn ô prompt (vì dùng prompt từ list creative, không gõ trực tiếp)
  function togglePromptSectionByTab(tabName) {
    const promptSection = document.querySelector("#aicomplex-root .aic-prompt-section");
    if (!promptSection) return;
    promptSection.style.display = (tabName === "Sáng tạo View") ? "none" : "";
  }

  // Toggle khu vực Sáng tạo View theo tab
  function toggleCreativeSection(tabName) {
    const sec = $("#aic-creative-section");
    if (!sec) return;
    sec.style.display = (tabName === "Sáng tạo View") ? "" : "none";
    if (tabName === "Sáng tạo View") {
      renderCreativeList();
    }
  }

  // Toggle khu vực Upscale 4K theo tab — ẩn toàn bộ UI render/prompt/settings khi Upscale active
  function toggleUpscaleSection(tabName) {
    const isUpscale = (tabName === "Upscale 4K");
    const upscaleSec = $("#aic-upscale-section");
    if (upscaleSec) upscaleSec.style.display = isUpscale ? "" : "none";
    // Ẩn các section không liên quan khi Upscale
    const hideWhenUpscale = [
      "#aic-upload-row-normal",
      ".aic-prompt-section",
      ".aic-selects-grid",
      ".aic-config-box",
      "#aic-run"
    ];
    hideWhenUpscale.forEach(sel => {
      const el = $(sel);
      if (el) el.style.display = isUpscale ? "none" : "";
    });
  }

  function openDonateModal() {
    // Tránh mở 2 lần
    if (document.getElementById("aic-donate-overlay")) return;

    const overlay = document.createElement("div");
    overlay.id = "aic-donate-overlay";
    // Convert Google Drive view link → direct image link
    // File ID: 1XTiszDN6RbhWwj5U2FfBlkFULjtef4BS
    const fileId = "1XTiszDN6RbhWwj5U2FfBlkFULjtef4BS";
    const qrUrls = [
      `https://drive.google.com/thumbnail?id=${fileId}&sz=w800`,
      `https://lh3.googleusercontent.com/d/${fileId}=w800`,
      `https://drive.google.com/uc?export=view&id=${fileId}`
    ];
    overlay.innerHTML = `
      <div class="aic-donate-modal">
        <div class="aic-donate-header">
          <div class="aic-donate-title">💖 Ủng hộ AIAI Studio</div>
          <button class="aic-donate-close" title="Đóng">×</button>
        </div>
        <div class="aic-donate-body">
          <p class="aic-donate-thank">Cảm ơn bạn đã ủng hộ! Quét QR bên dưới để chuyển khoản:</p>
          <div class="aic-donate-qr-wrap">
            <img class="aic-donate-qr" src="${qrUrls[0]}" alt="QR donate" data-fallback-idx="0">
          </div>
          <a href="https://drive.google.com/file/d/${fileId}/view" target="_blank" class="aic-donate-link">Mở QR trên Google Drive</a>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    // Fallback: nếu ảnh load lỗi, thử URL kế tiếp
    const qrImg = overlay.querySelector(".aic-donate-qr");
    qrImg.addEventListener("error", () => {
      let idx = parseInt(qrImg.dataset.fallbackIdx, 10);
      idx++;
      if (idx < qrUrls.length) {
        qrImg.dataset.fallbackIdx = idx;
        qrImg.src = qrUrls[idx];
      }
    });

    function closeModal() { overlay.remove(); }
    overlay.querySelector(".aic-donate-close").addEventListener("click", closeModal);
    overlay.addEventListener("click", e => {
      if (e.target === overlay) closeModal();
    });
  }

  // ==================== IMAGE EDITOR (vẽ vùng đỏ) ====================
  function openImageEditor(slotName) {
    const imgObj = slotName === "main" ? state.mainImage : state.refImage;
    if (!imgObj) return;

    // Tạo modal overlay
    const overlay = document.createElement("div");
    overlay.id = "aic-editor-overlay";
    overlay.innerHTML = `
      <div class="aic-editor-modal">
        <div class="aic-editor-header">
          <div class="aic-editor-title">Vẽ vùng cần chỉnh sửa (màu đỏ)</div>
          <button class="aic-editor-close" title="Hủy">×</button>
        </div>
        <div class="aic-editor-toolbar">
          <div class="aic-tool-group">
            <span class="aic-tool-label">Công cụ:</span>
            <button class="aic-tool-btn active" data-tool="brush">✏️ Nét vẽ</button>
            <button class="aic-tool-btn" data-tool="rect">⬜ Hình vuông</button>
          </div>
          <div class="aic-tool-group">
            <span class="aic-tool-label">Độ dày:</span>
            <input type="range" id="aic-tool-size" min="5" max="80" value="25">
            <span id="aic-tool-size-val">25px</span>
          </div>
          <div class="aic-tool-group">
            <span class="aic-tool-label">Độ mờ:</span>
            <input type="range" id="aic-tool-opacity" min="20" max="100" value="60">
            <span id="aic-tool-opacity-val">60%</span>
          </div>
          <div class="aic-tool-group">
            <button class="aic-tool-action" id="aic-tool-undo">↶ Hoàn tác</button>
            <button class="aic-tool-action" id="aic-tool-clear">🗑 Xóa hết</button>
          </div>
        </div>
        <div class="aic-editor-canvas-wrap">
          <canvas id="aic-edit-canvas"></canvas>
        </div>
        <div class="aic-editor-footer">
          <button class="aic-editor-btn-cancel">Hủy</button>
          <button class="aic-editor-btn-done">✓ Hoàn thành</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    const canvas = overlay.querySelector("#aic-edit-canvas");
    const ctx = canvas.getContext("2d");
    const wrap = overlay.querySelector(".aic-editor-canvas-wrap");

    // Load ảnh gốc vào canvas
    const baseImg = new Image();
    baseImg.crossOrigin = "anonymous";
    baseImg.onload = () => {
      // Scale ảnh để fit trong wrap (giữ aspect ratio)
      const wrapRect = wrap.getBoundingClientRect();
      const maxW = wrapRect.width - 20;
      const maxH = wrapRect.height - 20;
      let w = baseImg.naturalWidth;
      let h = baseImg.naturalHeight;
      const scale = Math.min(maxW / w, maxH / h, 1);
      w = w * scale;
      h = h * scale;
      canvas.width = baseImg.naturalWidth;   // canvas dùng size gốc
      canvas.height = baseImg.naturalHeight;
      canvas.style.width = w + "px";          // hiển thị scale
      canvas.style.height = h + "px";
      redraw();
    };
    baseImg.src = imgObj.dataUrl;

    // State editor
    let tool = "brush"; // 'brush' | 'rect'
    let brushSize = 25;
    let opacity = 0.6;
    let drawing = false;
    let strokes = []; // mỗi stroke: {tool, opacity, ...}
    let current = null;

    function redraw() {
      // Vẽ ảnh gốc
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(baseImg, 0, 0, canvas.width, canvas.height);
      // Vẽ tất cả các stroke đã lưu
      for (const s of strokes) drawStroke(s);
      // Vẽ stroke đang vẽ (preview)
      if (current) drawStroke(current);
    }

    function drawStroke(s) {
      ctx.save();
      ctx.globalAlpha = s.opacity;
      ctx.fillStyle = "#ff0000";
      ctx.strokeStyle = "#ff0000";
      if (s.tool === "brush") {
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.lineWidth = s.size;
        ctx.beginPath();
        for (let i = 0; i < s.points.length; i++) {
          const p = s.points[i];
          if (i === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        }
        ctx.stroke();
      } else if (s.tool === "rect") {
        const x = Math.min(s.start.x, s.end.x);
        const y = Math.min(s.start.y, s.end.y);
        const w = Math.abs(s.end.x - s.start.x);
        const h = Math.abs(s.end.y - s.start.y);
        ctx.fillRect(x, y, w, h);
      }
      ctx.restore();
    }

    // Convert mouse coord -> canvas coord (vì canvas có scale)
    function getPos(e) {
      const r = canvas.getBoundingClientRect();
      const sx = canvas.width / r.width;
      const sy = canvas.height / r.height;
      return {
        x: (e.clientX - r.left) * sx,
        y: (e.clientY - r.top) * sy
      };
    }

    canvas.addEventListener("mousedown", e => {
      drawing = true;
      const p = getPos(e);
      if (tool === "brush") {
        current = { tool: "brush", size: brushSize, opacity, points: [p] };
      } else {
        current = { tool: "rect", opacity, start: p, end: p };
      }
      redraw();
    });
    canvas.addEventListener("mousemove", e => {
      if (!drawing) return;
      const p = getPos(e);
      if (current.tool === "brush") current.points.push(p);
      else current.end = p;
      redraw();
    });
    function endDraw() {
      if (!drawing) return;
      drawing = false;
      if (current) {
        // Bỏ qua stroke quá nhỏ (click không kéo)
        if (current.tool === "brush" && current.points.length < 2) {
          current = null;
          redraw();
          return;
        }
        if (current.tool === "rect") {
          const w = Math.abs(current.end.x - current.start.x);
          const h = Math.abs(current.end.y - current.start.y);
          if (w < 5 || h < 5) { current = null; redraw(); return; }
        }
        strokes.push(current);
        current = null;
      }
      redraw();
    }
    canvas.addEventListener("mouseup", endDraw);
    canvas.addEventListener("mouseleave", endDraw);

    // Toolbar handlers
    overlay.querySelectorAll(".aic-tool-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        overlay.querySelectorAll(".aic-tool-btn").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        tool = btn.dataset.tool;
      });
    });
    const sizeInput = overlay.querySelector("#aic-tool-size");
    const sizeVal = overlay.querySelector("#aic-tool-size-val");
    sizeInput.addEventListener("input", () => {
      brushSize = parseInt(sizeInput.value, 10);
      sizeVal.textContent = brushSize + "px";
    });
    const opInput = overlay.querySelector("#aic-tool-opacity");
    const opVal = overlay.querySelector("#aic-tool-opacity-val");
    opInput.addEventListener("input", () => {
      opacity = parseInt(opInput.value, 10) / 100;
      opVal.textContent = opInput.value + "%";
    });

    overlay.querySelector("#aic-tool-undo").addEventListener("click", () => {
      strokes.pop();
      redraw();
    });
    overlay.querySelector("#aic-tool-clear").addEventListener("click", () => {
      strokes = [];
      redraw();
    });

    // Đóng modal
    function closeModal() {
      overlay.remove();
    }
    overlay.querySelector(".aic-editor-close").addEventListener("click", closeModal);
    overlay.querySelector(".aic-editor-btn-cancel").addEventListener("click", closeModal);

    // Hoàn thành: export canvas → ghi đè vào ảnh trong state
    overlay.querySelector(".aic-editor-btn-done").addEventListener("click", () => {
      const newDataUrl = canvas.toDataURL("image/png");
      if (slotName === "main") {
        state.mainImage = { ...state.mainImage, dataUrl: newDataUrl };
      } else {
        state.refImage = { ...state.refImage, dataUrl: newDataUrl };
      }
      // Render lại preview với ảnh mới
      const area = slotName === "main" ? $("#aic-upload-main") : $("#aic-upload-ref");
      renderUploadPreview(area, slotName);
      closeModal();
      toast("✅ Đã lưu vùng đỏ vào ảnh", "success");
    });
  }


  // Tìm ô prompt của Flow (vùng khoanh đỏ trong ảnh 2)
  function findFlowPromptInput() {
    const candidates = [];
    $$("textarea").forEach(el => {
      if (isInsideExtension(el) || !isVisible(el)) return;
      const ph = (el.getAttribute("placeholder") || "").toLowerCase();
      const aria = (el.getAttribute("aria-label") || "").toLowerCase();
      let score = 0;
      if (ph.includes("muốn tạo") || ph.includes("want to create") || ph.includes("describe")) score += 100;
      if (aria.includes("prompt") || aria.includes("describe")) score += 50;
      const r = el.getBoundingClientRect();
      if (r.width > 300) score += 20;
      if (r.top > window.innerHeight * 0.5) score += 30;
      candidates.push({ el, score });
    });
    $$('[contenteditable="true"]').forEach(el => {
      if (isInsideExtension(el) || !isVisible(el)) return;
      const aria = (el.getAttribute("aria-label") || "").toLowerCase();
      let score = 10;
      if (aria.includes("prompt") || aria.includes("describe")) score += 50;
      const r = el.getBoundingClientRect();
      if (r.width > 300) score += 20;
      if (r.top > window.innerHeight * 0.5) score += 30;
      candidates.push({ el, score });
    });
    candidates.sort((a, b) => b.score - a.score);
    return candidates.length ? candidates[0].el : null;
  }

  // Tìm nút "+" thêm media bên trái ô prompt
  function findFlowAddMediaButton() {
    const promptEl = findFlowPromptInput();
    if (!promptEl) return null;
    let container = promptEl.closest("form");
    if (!container) {
      let p = promptEl.parentElement;
      for (let i = 0; i < 5 && p; i++) { container = p; p = p.parentElement; }
    }
    if (!container) return null;
    const buttons = $$('button, [role="button"]', container);
    for (const b of buttons) {
      if (isInsideExtension(b)) continue;
      const aria = (b.getAttribute("aria-label") || "").toLowerCase();
      const txt = (b.textContent || "").trim();
      if (aria.includes("upload") || aria.includes("add") || aria.includes("attach") ||
          aria.includes("media") || aria.includes("file") || aria.includes("image") ||
          aria.includes("thêm") || aria.includes("tải") || aria.includes("insert")) {
        return b;
      }
      if ((txt === "+" || txt === "") && b.querySelector("svg")) {
        const r = b.getBoundingClientRect();
        const pr = promptEl.getBoundingClientRect();
        if (r.left < pr.left + 80 && Math.abs(r.top - pr.top) < 100) return b;
      }
    }
    return null;
  }

  // Tìm input file ẩn bất kỳ trong trang Flow
  function findFlowFileInput() {
    const inputs = $$('input[type="file"]');
    for (const inp of inputs) {
      if (isInsideExtension(inp)) continue;
      const accept = (inp.getAttribute("accept") || "").toLowerCase();
      if (accept.includes("image") || accept === "" || accept === "*/*") return inp;
    }
    return null;
  }

  // Tìm ô setting "Nano Banana Pro x4" (vùng đỏ ảnh 3) - phải click vào đây để mở popup
  function findFlowSettingsButton() {
    // Cách 1: Tìm element clickable chứa "Nano Banana" + "x" (vd "x4", "x2"...)
    const allClickable = $$('button, [role="button"], [tabindex]');
    const matched = [];
    for (const b of allClickable) {
      if (isInsideExtension(b) || !isVisible(b)) continue;
      const t = (b.textContent || "").trim();
      if (/Nano Banana/i.test(t) && /x\d+/i.test(t)) {
        const r = b.getBoundingClientRect();
        // Element phải nhỏ gọn (không phải container lớn bao quanh)
        if (r.width > 80 && r.width < 400 && r.height < 80) {
          matched.push({ el: b, area: r.width * r.height });
        }
      }
    }
    if (matched.length) {
      // Lấy element nhỏ nhất (gần với button thực sự nhất)
      matched.sort((a, b) => a.area - b.area);
      return matched[0].el;
    }

    // Cách 2: Tìm theo text "Nano Banana" rồi tìm parent clickable
    const all = $$('*');
    for (const el of all) {
      if (isInsideExtension(el) || !isVisible(el)) continue;
      const direct = Array.from(el.childNodes).filter(n => n.nodeType === 3).map(n => n.textContent).join("");
      if (/Nano Banana/i.test(direct)) {
        const clickable = el.closest('button, [role="button"], [tabindex]');
        if (clickable) {
          const r = clickable.getBoundingClientRect();
          if (r.width > 80 && r.width < 400) return clickable;
        }
      }
    }
    return null;
  }

  // Tìm nút mũi tên gen (nằm ở góc PHẢI DƯỚI ô prompt, ngay cạnh ô "Nano Banana Pro x4")
  function findFlowRunButton() {
    const promptEl = findFlowPromptInput();
    if (!promptEl) {
      console.warn("[AICOMPLEX] findFlowRunButton: không tìm thấy ô prompt");
      return null;
    }
    const settingsBtn = findFlowSettingsButton();

    // Mốc tham chiếu: ô prompt và ô setting
    const promptRect = promptEl.getBoundingClientRect();
    const settingsRect = settingsBtn ? settingsBtn.getBoundingClientRect() : null;

    console.log("[AICOMPLEX] findFlowRunButton debug:",
      "promptRect:", JSON.stringify({ left: Math.round(promptRect.left), top: Math.round(promptRect.top), right: Math.round(promptRect.right), bottom: Math.round(promptRect.bottom), w: Math.round(promptRect.width), h: Math.round(promptRect.height) }),
      "settingsRect:", settingsRect ? JSON.stringify({ left: Math.round(settingsRect.left), top: Math.round(settingsRect.top), right: Math.round(settingsRect.right), bottom: Math.round(settingsRect.bottom) }) : "null"
    );

    const candidates = [];
    const rejected = [];
    $$('button, [role="button"]').forEach(b => {
      if (isInsideExtension(b)) return;
      if (!isVisible(b)) return;

      const r = b.getBoundingClientRect();
      const aria = (b.getAttribute("aria-label") || "").toLowerCase();
      const title = (b.getAttribute("title") || "").toLowerCase();
      const txt = (b.textContent || "").trim();
      const tag = `[${Math.round(r.width)}x${Math.round(r.height)} @(${Math.round(r.left)},${Math.round(r.top)}) aria="${aria}" txt="${txt.substring(0,20)}"]`;

      // ĐIỀU KIỆN 1: Phải là button NHỎ (icon button)
      if (r.width > 70 || r.height > 70 || r.width < 20 || r.height < 20) {
        return;
      }

      // ĐIỀU KIỆN 2: Phải nằm trong vùng phải của prompt area
      // Nới lỏng: nút có thể nằm ở nửa phải của prompt, hoặc ngay bên phải prompt
      if (r.right < promptRect.left + promptRect.width * 0.3) {
        rejected.push({ tag, reason: "quá xa bên trái" });
        return;
      }
      if (r.left > promptRect.right + 150) {
        rejected.push({ tag, reason: "quá xa bên phải" });
        return;
      }

      // ĐIỀU KIỆN 3: Chiều dọc — nới rộng: cho phép nút nằm trong khoảng từ top-50 đến bottom+50 của prompt
      // (prompt bar của Flow có thể cao hơn textarea, nút nằm ở thanh dưới)
      if (r.top < promptRect.top - 50 || r.bottom > promptRect.bottom + 50) {
        rejected.push({ tag, reason: `ngoài vùng dọc prompt (btn.top=${Math.round(r.top)} prompt.top=${Math.round(promptRect.top)} prompt.bottom=${Math.round(promptRect.bottom)})` });
        return;
      }

      let score = 0;

      // Ưu tiên cao nếu aria-label có từ khóa submit/send/generate
      if (aria.includes("submit") || aria.includes("send") || aria.includes("generate") ||
          aria.includes("gửi") || aria.includes("tạo") || aria.includes("create") ||
          aria.includes("arrow") || aria.includes("run")) score += 100;
      if (title.includes("submit") || title.includes("send") || title.includes("generate")) score += 80;

      // Ưu tiên cao: nút có icon google-symbols (selector chính xác của Flow)
      const googleIcon = b.querySelector("i.google-symbols");
      if (googleIcon) score += 60;

      // Có icon SVG hoặc icon element
      const svg = b.querySelector("svg");
      if (svg) score += 30;
      const iconEl = b.querySelector("i");
      if (iconEl && !googleIcon) score += 15;

      // Text rỗng hoặc rất ngắn (vì là nút icon)
      if (txt.length < 3) score += 20;

      // Nằm bên phải ô setting "Nano Banana" → bonus
      if (settingsRect && r.left > settingsRect.right - 10) {
        score += 40;
      }

      // Nằm ở rìa phải → bonus
      if (r.left > promptRect.right - 100) score += 20;

      candidates.push({ el: b, score, rect: r, tag });
    });

    // Log debug
    if (rejected.length > 0) {
      console.log("[AICOMPLEX] findFlowRunButton rejected:", rejected.slice(0, 5).map(r => `${r.tag} → ${r.reason}`));
    }
    if (candidates.length > 0) {
      console.log("[AICOMPLEX] findFlowRunButton candidates:", candidates.map(c => `${c.tag} score=${c.score}`));
    } else {
      // Không tìm thấy → dump TẤT CẢ button nhỏ trên trang để debug
      console.warn("[AICOMPLEX] findFlowRunButton: KHÔNG CÓ candidate nào!");
      const allSmallBtns = [];
      $$('button, [role="button"]').forEach(b => {
        if (isInsideExtension(b) || !isVisible(b)) return;
        const r = b.getBoundingClientRect();
        if (r.width > 100 || r.height > 100) return;
        const aria = (b.getAttribute("aria-label") || "");
        const txt = (b.textContent || "").trim();
        allSmallBtns.push(`[${Math.round(r.width)}x${Math.round(r.height)} @(${Math.round(r.left)},${Math.round(r.top)}) aria="${aria}" txt="${txt.substring(0,30)}"]`);
      });
      console.warn("[AICOMPLEX] Tất cả button nhỏ trên trang:", allSmallBtns);
      return null;
    }

    // Lấy nút có score cao nhất, nếu hòa thì lấy nút nằm xa bên phải nhất
    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.rect.left - a.rect.left;
    });

    console.log("[AICOMPLEX] findFlowRunButton → chọn:", candidates[0].tag, "score=", candidates[0].score);
    return candidates[0].el;
  }

  // ==================== RE-USE PROMPT (mũi tên cong trên ảnh kết quả) ====================
  // Khi Flow đã gen xong, mỗi ảnh kết quả có toolbar gồm: ❤️ (yêu thích) + ↪️ (re-use) + ⋮ (menu).
  // ⚠️ Toolbar CHỈ HIỆN KHI HOVER vào ảnh — nếu không hover thì DOM không có nút này.
  // Click nút re-use → Flow tự fill lại prompt + ảnh + setting cũ → chỉ cần Enter là chạy lại.

  // Tìm tất cả ảnh kết quả của Flow (kể cả ảnh đang gen / placeholder đen)
  // ⚠️ Flow render ảnh MỚI NHẤT ở TRÊN CÙNG BÊN TRÁI (top nhỏ nhất + left nhỏ nhất)
  // Khi đang gen, Flow tạo placeholder đen (chưa có <img>), bên trong có:
  //   - text "12%" / "30%" (% đang load)
  //   - nút mũi tên ↪️ ở góc dưới phải (đã có ngay từ lúc bắt đầu)
  function findFlowResultImages() {
    const imgs = [];
    const promptEl = findFlowPromptInput();
    const promptRect = promptEl ? promptEl.getBoundingClientRect() : null;

    // Helper: check 1 element có nằm trong ô prompt không (loại bỏ ảnh user paste)
    function isInsidePromptBox(r) {
      if (!promptRect) return false;
      return r.left >= promptRect.left - 10 && r.right <= promptRect.right + 10 &&
             r.top >= promptRect.top - 10 && r.bottom <= promptRect.bottom + 10;
    }

    // 1. Bắt ảnh THẬT (đã render xong) qua tag <img>
    const seenContainers = new Set();
    $$('img').forEach(img => {
      if (isInsideExtension(img) || !isVisible(img)) return;
      const r = img.getBoundingClientRect();
      if (r.width < 150 || r.height < 150) return;
      if (isInsidePromptBox(r)) return;

      // Lấy container cha gần nhất (chứa cả toolbar + nút re-use)
      let container = img;
      let depth = 0;
      while (container.parentElement && depth < 4) {
        const cr = container.parentElement.getBoundingClientRect();
        if (cr.width <= r.width * 1.2 && cr.height <= r.height * 1.3) {
          container = container.parentElement;
          depth++;
        } else break;
      }
      if (seenContainers.has(container)) return;
      seenContainers.add(container);

      imgs.push({ el: img, container, rect: r, isLoading: false });
    });

    // 2. Bắt PLACEHOLDER đang gen (chưa có <img>, chỉ có div đen + text % + nút mũi tên)
    // Heuristic: tìm div có kích thước lớn (>=150px), nền tối, KHÔNG có <img> bên trong,
    // CÓ text "%" hoặc CÓ button bên trong
    $$('div, [class*="tile"], [class*="card"], [class*="result"], [class*="image"]').forEach(div => {
      if (isInsideExtension(div) || !isVisible(div)) return;
      const r = div.getBoundingClientRect();
      if (r.width < 200 || r.height < 200) return;
      if (r.width > 900 || r.height > 900) return; // không phải toàn bộ gallery
      if (isInsidePromptBox(r)) return;
      if (seenContainers.has(div)) return;
      // Đã có <img> bên trong → là ảnh thật, đã được bắt ở bước 1
      if (div.querySelector('img')) return;
      // Phải có ít nhất 1 dấu hiệu loading: text "%" hoặc nút bên trong
      const txt = (div.textContent || "").trim();
      const hasPercent = /\b\d{1,3}\s*%/.test(txt);
      const hasButton = !!div.querySelector('button, [role="button"]');
      if (!hasPercent && !hasButton) return;
      // Loại bỏ container quá lớn / chứa nhiều ảnh con
      const innerImgs = div.querySelectorAll('img');
      if (innerImgs.length > 0) return;
      // Không nằm chồng lên container đã có
      let overlap = false;
      for (const c of seenContainers) {
        if (c.contains(div) || div.contains(c)) { overlap = true; break; }
      }
      if (overlap) return;
      seenContainers.add(div);

      imgs.push({ el: div, container: div, rect: r, isLoading: true });
    });

    // Sort: ảnh MỚI NHẤT ở TRÊN CÙNG BÊN TRÁI
    imgs.sort((a, b) => {
      if (Math.abs(a.rect.top - b.rect.top) < 50) {
        return a.rect.left - b.rect.left;
      }
      return a.rect.top - b.rect.top;
    });
    return imgs;
  }

  // Trigger hover lên 1 element (giả lập chuột rê vào)
  function dispatchHover(el) {
    if (!el) return;
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const eventOpts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: cx,
      clientY: cy,
      button: 0
    };
    // Dispatch chuỗi event giống browser khi user hover
    try { el.dispatchEvent(new PointerEvent("pointerover", { ...eventOpts, pointerType: "mouse" })); } catch {}
    try { el.dispatchEvent(new PointerEvent("pointerenter", { ...eventOpts, pointerType: "mouse" })); } catch {}
    try { el.dispatchEvent(new MouseEvent("mouseover", eventOpts)); } catch {}
    try { el.dispatchEvent(new MouseEvent("mouseenter", eventOpts)); } catch {}
    try { el.dispatchEvent(new MouseEvent("mousemove", eventOpts)); } catch {}
  }

  // Tìm nút mũi tên re-use bên trong/gần 1 ảnh cụ thể
  // ⚠️ Vị trí nút: GÓC DƯỚI PHẢI của ô ảnh hoặc thanh overlay text bên dưới
  // Nút có tooltip "Reuse Prompt", có thể là button, div, span, a, hoặc bất kỳ element nào
  function findReuseButtonNearImage(imgItem) {
    if (!imgItem) return null;
    const imgEl = imgItem.el || imgItem;
    const container = imgItem.container || imgEl;
    const imgRect = imgEl.getBoundingClientRect();

    // === CHIẾN LƯỢC 1: Tìm TRỰC TIẾP theo aria-label / data-tooltip / title chứa "reuse" ===
    // Quét toàn bộ DOM — nhanh và chính xác nhất
    const directSelectors = [
      '[aria-label*="euse" i]',        // Reuse Prompt, reuse
      '[data-tooltip*="euse" i]',
      '[title*="euse" i]',
      '[aria-label*="se prompt" i]',    // Use Prompt, Reuse Prompt
      '[data-tooltip*="se prompt" i]',
      '[title*="se prompt" i]',
      '[aria-label*="se this prompt" i]',
      '[data-tooltip*="se this prompt" i]',
    ];
    for (const sel of directSelectors) {
      try {
        const els = $$(sel);
        for (const el of els) {
          if (isInsideExtension(el) || !isVisible(el)) continue;
          const r = el.getBoundingClientRect();
          // Phải gần ảnh (trong 80px)
          if (r.right < imgRect.left - 80 || r.left > imgRect.right + 80) continue;
          if (r.bottom < imgRect.top - 80 || r.top > imgRect.bottom + 80) continue;
          // Tìm thấy! Lấy element clickable gần nhất
          const clickable = el.closest('button, [role="button"]') || el;
          console.log("[AICOMPLEX] findReuseButton: TRỰC TIẾP tìm thấy qua selector", sel,
            "tag:", clickable.tagName, "aria:", clickable.getAttribute("aria-label"),
            `rect: ${Math.round(r.width)}x${Math.round(r.height)} @(${Math.round(r.left)},${Math.round(r.top)})`);
          return clickable;
        }
      } catch (e) { /* selector không hỗ trợ */ }
    }

    // === CHIẾN LƯỢC 2: Quét tất cả clickable elements gần ảnh ===
    const candidates = [];
    const allButtons = new Set();

    // Mở rộng selector: bao gồm cả div, span, a có thể click được
    const wideSelector = 'button, [role="button"], [tabindex], a, [onclick], [class*="btn"], [class*="button"], [class*="icon"]';

    container.querySelectorAll(wideSelector).forEach(b => allButtons.add(b));
    let p = container.parentElement;
    let d = 0;
    while (p && d < 5) {
      p.querySelectorAll(wideSelector).forEach(b => allButtons.add(b));
      p = p.parentElement;
      d++;
    }
    // Quét toàn bộ trang — nút có thể nằm ở overlay riêng
    $$(wideSelector).forEach(b => {
      if (allButtons.has(b)) return;
      const r = b.getBoundingClientRect();
      if (r.right >= imgRect.left - 80 && r.left <= imgRect.right + 80 &&
          r.bottom >= imgRect.top - 80 && r.top <= imgRect.bottom + 80) {
        allButtons.add(b);
      }
    });

    allButtons.forEach(b => {
      if (isInsideExtension(b) || !isVisible(b)) return;
      const r = b.getBoundingClientRect();
      // Element nhỏ (icon-sized)
      if (r.width > 60 || r.height > 60 || r.width < 14 || r.height < 14) return;

      // Phải nằm gần vùng ảnh (±50px)
      if (r.left < imgRect.left - 50 || r.right > imgRect.right + 50) return;
      if (r.top < imgRect.top - 50 || r.bottom > imgRect.bottom + 50) return;

      const aria = (b.getAttribute("aria-label") || "").toLowerCase();
      const title = (b.getAttribute("title") || "").toLowerCase();
      const dataTooltip = (b.getAttribute("data-tooltip") || "").toLowerCase();
      const combo = aria + " | " + title + " | " + dataTooltip;

      // LOẠI BỎ: yêu thích, menu, download, share, edit, delete
      if (combo.includes("favorite") || combo.includes("yêu thích") || combo.includes("like") ||
          combo.includes("menu") || combo.includes("more") || combo.includes("options") ||
          combo.includes("tùy chọn") || combo.includes("tuỳ chọn") ||
          combo.includes("download") || combo.includes("tải") ||
          combo.includes("delete") || combo.includes("xoá") || combo.includes("xóa") ||
          combo.includes("share") || combo.includes("chia sẻ") ||
          combo.includes("edit") || combo.includes("chỉnh sửa")) return;

      let score = 0;

      // Pattern aria/title rõ ràng
      const reusePatterns = [
        "reuse prompt", "reuse", "re-use prompt", "re-use",
        "use this prompt", "use prompt",
        "sử dụng câu lệnh", "sử dụng lại câu lệnh", "dùng lại câu lệnh",
        "reuse this prompt", "use again", "re-run", "rerun",
        "chạy lại", "tạo lại với câu lệnh", "sử dụng câu lệnh này",
        "tái sử dụng"
      ];
      for (const pat of reusePatterns) {
        if (combo.includes(pat)) { score += 200; break; }
      }

      // ⭐ ƯU TIÊN VỊ TRÍ: nút nằm ở GÓC DƯỚI PHẢI của ảnh
      const relX = (r.left + r.width / 2 - imgRect.left) / imgRect.width;
      const relY = (r.top + r.height / 2 - imgRect.top) / imgRect.height;
      if (relX > 0.6 && relY > 0.6) {
        score += 100;
      } else if (relX > 0.4 && relY > 0.5) {
        score += 30;
      }

      // Pattern SVG (mũi tên cong)
      const svg = b.querySelector("svg");
      if (svg) {
        score += 5;
        const svgHTML = svg.innerHTML.toLowerCase();
        if (svgHTML.includes("redo") || svgHTML.includes("replay") ||
            svgHTML.includes("refresh") || svgHTML.includes("rotate") ||
            svgHTML.includes("arrow") || svgHTML.includes("path")) score += 30;
      }

      // Icon element
      const iconEl = b.querySelector("i");
      if (iconEl) score += 10;

      if (score < 200 && (svg || iconEl)) score += 15;

      candidates.push({ el: b, score, rect: r, relX, relY, aria: combo });
    });

    if (!candidates.length) {
      console.warn("[AICOMPLEX] findReuseButton: không có candidate (allButtons.size=" + allButtons.size + ")");
      return null;
    }

    candidates.sort((a, b) => b.score - a.score);

    console.log("[AICOMPLEX] Re-use candidates:",
      candidates.slice(0, 5).map(c => ({
        score: c.score,
        aria: c.aria,
        pos: `${c.relX.toFixed(2)},${c.relY.toFixed(2)}`,
        size: `${Math.round(c.rect.width)}x${Math.round(c.rect.height)}`,
        at: `(${Math.round(c.rect.left)},${Math.round(c.rect.top)})`
      })));

    return candidates[0].el;
  }

  // Click nút re-use trên ảnh kết quả MỚI NHẤT (ảnh đang loading)
  // CHIẾN LƯỢC: Không tìm DOM element (Flow render nút trong shadow/overlay khó detect)
  // Thay vào đó:
  //   1. Tìm ảnh đang loading đầu tiên (placeholder)
  //   2. Scroll vào view + CDP hover vào giữa ảnh → nút Reuse hiện ra
  //   3. CDP click thẳng vào tọa độ góc dưới phải ảnh (nơi nút Reuse nằm)
  //   4. Kiểm tra prompt đã được fill chưa
  async function clickReuseAndWait() {
    const imgs = findFlowResultImages();
    if (!imgs.length) {
      return { ok: false, reason: "Không tìm thấy ảnh kết quả nào" };
    }

    // Tìm ảnh đang loading (isLoading=true) — ưu tiên ảnh đầu tiên đang gen
    let targetItem = imgs.find(i => i.isLoading);
    if (!targetItem) {
      // Không có ảnh loading → lấy ảnh đầu tiên (mới nhất)
      targetItem = imgs[0];
    }
    const targetEl = targetItem.el;
    const targetRect = targetEl.getBoundingClientRect();
    console.log(`[AICOMPLEX] Re-use: target ảnh (isLoading=${targetItem.isLoading}, rect=${Math.round(targetRect.width)}x${Math.round(targetRect.height)} @${Math.round(targetRect.left)},${Math.round(targetRect.top)})`);

    // Scroll ảnh vào view
    try {
      targetEl.scrollIntoView({ behavior: "instant", block: "center" });
    } catch {}
    await sleep(400);

    // Lấy lại rect sau scroll
    const rect = targetEl.getBoundingClientRect();
    const centerX = Math.round(rect.left + rect.width / 2);
    const centerY = Math.round(rect.top + rect.height / 2);

    // BƯỚC 1: CDP hover vào GIỮA ảnh → trigger nút Reuse hiện ra
    console.log(`[AICOMPLEX] Re-use: CDP hover vào giữa ảnh (${centerX}, ${centerY})`);
    for (let h = 0; h < 3; h++) {
      try {
        await chrome.runtime.sendMessage({ action: "CDP_TRUSTED_CLICK", x: centerX, y: centerY, hoverOnly: true });
      } catch {}
      await sleep(300);
    }

    // BƯỚC 2: Thử tìm nút Reuse bằng DOM trước (nếu hover thành công, nút đã hiện)
    let reuseBtn = findReuseButtonNearImage(targetItem);
    if (reuseBtn) {
      console.log("[AICOMPLEX] Re-use: tìm thấy nút DOM, CDP click vào nút");
      const ok = await cdpTrustedClick(reuseBtn);
      if (ok) {
        return await waitForPromptFill();
      }
    }

    // BƯỚC 3: Không tìm thấy DOM → CDP click thẳng vào tọa độ góc dưới phải
    // Nút Reuse nằm ở góc dưới phải ảnh, ngay trên dòng text prompt
    // Dựa trên screenshot: nút tròn ~30px, center ở khoảng (right-25, bottom-45)
    const freshRect = targetEl.getBoundingClientRect();
    
    // Tọa độ tuyệt đối dựa trên kích thước thực tế — KHÔNG dùng % vì ảnh có thể khác size
    // Nút nằm cách mép phải ~20-30px, cách mép dưới ~30-50px
    const tryCoords = [
      { x: Math.round(freshRect.right - 25),  y: Math.round(freshRect.bottom - 40), label: "right-25, bottom-40" },
      { x: Math.round(freshRect.right - 20),  y: Math.round(freshRect.bottom - 35), label: "right-20, bottom-35" },
      { x: Math.round(freshRect.right - 30),  y: Math.round(freshRect.bottom - 45), label: "right-30, bottom-45" },
      { x: Math.round(freshRect.right - 35),  y: Math.round(freshRect.bottom - 30), label: "right-35, bottom-30" },
      { x: Math.round(freshRect.right - 15),  y: Math.round(freshRect.bottom - 50), label: "right-15, bottom-50" },
      { x: Math.round(freshRect.right - 25),  y: Math.round(freshRect.bottom - 55), label: "right-25, bottom-55" },
    ];

    for (const coord of tryCoords) {
      // Hover trước rồi click (đảm bảo nút hiện ra)
      console.log(`[AICOMPLEX] Re-use FALLBACK: hover+click tại (${coord.x}, ${coord.y}) — ${coord.label}`);
      try {
        // Hover
        await chrome.runtime.sendMessage({ action: "CDP_TRUSTED_CLICK", x: coord.x, y: coord.y, hoverOnly: true });
        await sleep(200);
        // Click
        const response = await chrome.runtime.sendMessage({ action: "CDP_TRUSTED_CLICK", x: coord.x, y: coord.y });
        if (!response || !response.ok) continue;
      } catch (e) {
        console.warn("[AICOMPLEX] Re-use FALLBACK error:", e.message);
        continue;
      }

      // Đợi xem prompt có được fill không
      const result = await waitForPromptFill(2000);
      if (result.ok) {
        console.log(`[AICOMPLEX] Re-use FALLBACK thành công tại ${coord.label}`);
        return result;
      }
    }

    return { ok: false, reason: "Không click được nút Reuse Prompt (đã thử hover+click nhiều tọa độ)" };
  }

  // Helper: đợi Flow fill lại prompt sau khi click Reuse
  async function waitForPromptFill(timeout = 8000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const promptEl = findFlowPromptInput();
      if (promptEl) {
        const v = promptEl.value !== undefined ? promptEl.value :
                  (promptEl.innerText || promptEl.textContent || "");
        if (v && v.trim().length > 5) {
          await sleep(800);
          return { ok: true };
        }
      }
      await sleep(300);
    }
    return { ok: false, reason: "Flow không fill lại prompt sau khi click" };
  }

  // Click vào element có text khớp (trong popup)
  async function clickByText(text, options = {}) {
    const { exact = true, retry = 3, delay = 150 } = options;
    for (let attempt = 0; attempt < retry; attempt++) {
      const all = $$('button, [role="button"], [role="option"], [role="menuitem"], [role="menuitemradio"], [role="radio"], [role="tab"], li, span, div');
      for (const el of all) {
        if (isInsideExtension(el) || !isVisible(el)) continue;
        const t = (el.textContent || "").trim();
        const matched = exact ? (t === text) : t.includes(text);
        if (matched) {
          const clickable = el.closest('button, [role="button"], [role="option"], [role="menuitem"], [role="menuitemradio"], [role="radio"], [role="tab"]') || el;
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && r.width < 400) {
            clickable.click();
            await sleep(delay);
            return true;
          }
        }
      }
      await sleep(200);
    }
    return false;
  }

  // ==================== TYPE TEXT INTO FLOW (giả lập gõ phím từng ký tự) ====================
  async function typeIntoFlow(el, text) {
    if (!el) return false;
    el.focus();
    el.click();
    await sleep(150);

    const isInput = el.tagName === "TEXTAREA" || el.tagName === "INPUT";

    // 1. Clear nội dung cũ trước (chọn tất cả + xóa)
    if (isInput) {
      const proto = Object.getPrototypeOf(el);
      const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
      setter.call(el, "");
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
    } else {
      // contenteditable - dùng selectAll + delete
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand("delete", false);
    }
    await sleep(100);

    // 2. Gõ TỪNG KÝ TỰ với đầy đủ event keydown -> keypress -> input -> keyup
    const proto = isInput ? Object.getPrototypeOf(el) : null;
    const setter = isInput ? Object.getOwnPropertyDescriptor(proto, "value").set : null;
    let currentValue = "";

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      const code = ch.charCodeAt(0);

      // keydown
      el.dispatchEvent(new KeyboardEvent("keydown", {
        key: ch, code: "Key" + ch.toUpperCase(),
        keyCode: code, which: code,
        bubbles: true, cancelable: true
      }));

      // keypress (deprecated nhưng một số framework vẫn nghe)
      el.dispatchEvent(new KeyboardEvent("keypress", {
        key: ch, code: "Key" + ch.toUpperCase(),
        keyCode: code, which: code,
        bubbles: true, cancelable: true
      }));

      // beforeinput
      el.dispatchEvent(new InputEvent("beforeinput", {
        bubbles: true, cancelable: true,
        data: ch, inputType: "insertText"
      }));

      // Cập nhật giá trị
      currentValue += ch;
      if (isInput) {
        setter.call(el, currentValue);
      } else {
        // contenteditable: dùng execCommand insertText (giả lập gõ thực sự)
        const ok = document.execCommand("insertText", false, ch);
        if (!ok) {
          // Fallback: chèn text node thủ công
          const range = document.getSelection().getRangeAt(0);
          range.deleteContents();
          range.insertNode(document.createTextNode(ch));
          range.collapse(false);
        }
      }

      // input event
      el.dispatchEvent(new InputEvent("input", {
        bubbles: true, cancelable: false,
        data: ch, inputType: "insertText"
      }));

      // keyup
      el.dispatchEvent(new KeyboardEvent("keyup", {
        key: ch, code: "Key" + ch.toUpperCase(),
        keyCode: code, which: code,
        bubbles: true, cancelable: true
      }));

      // Delay giữa các ký tự để giả lập tốc độ gõ thật
      await sleep(15);
    }

    // 3. Trigger change cuối cùng
    el.dispatchEvent(new Event("change", { bubbles: true }));
    await sleep(200);
    return true;
  }

  // ==================== PASTE IMAGE VÀO Ô PROMPT CỦA FLOW ====================
  // Chỉ paste TRỰC TIẾP vào ô prompt - đó là cách duy nhất Flow nhận ảnh
  async function pasteImageIntoPrompt(imageObj, promptEl) {
    if (!imageObj || !promptEl) return false;

    const file = await dataUrlToFile(imageObj.dataUrl, imageObj.name);

    // Focus vào ô prompt
    promptEl.focus();
    promptEl.click();
    await sleep(200);

    // Tạo DataTransfer chứa file ảnh
    const dt = new DataTransfer();
    dt.items.add(file);

    // Dispatch paste event với clipboardData chứa file
    const pasteEvent = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dt
    });
    try {
      Object.defineProperty(pasteEvent, "clipboardData", { value: dt });
    } catch {}

    promptEl.dispatchEvent(pasteEvent);
    await sleep(500); // Chờ Flow bắt đầu xử lý

    return true;
  }

  async function sendImageToFlow(imageObj) {
    if (!imageObj) return false;
    const promptEl = findFlowPromptInput();
    if (!promptEl) {
      console.error("[AICOMPLEX] Không tìm thấy ô prompt Flow");
      return false;
    }
    return await pasteImageIntoPrompt(imageObj, promptEl);
  }

  // ==================== CONFIGURE FLOW SETTINGS ====================
  // Tìm popup setting đang mở (sau khi click ô "Nano Banana Pro x4")
  function findOpenSettingsPopup() {
    // Popup setting đặc trưng có: Image/Video tabs + tỷ lệ (16:9, 4:3...) + xN options + "Nano Banana"
    const candidates = $$('div, [role="dialog"], [role="menu"], [role="listbox"], [role="tabpanel"]');
    let best = null;
    let bestScore = 0;

    for (const el of candidates) {
      if (isInsideExtension(el) || !isVisible(el)) continue;
      const t = el.textContent || "";

      let score = 0;
      // Check các đặc trưng popup
      if (/16:9/.test(t)) score += 10;
      if (/4:3/.test(t)) score += 10;
      if (/1:1/.test(t)) score += 10;
      if (/3:4/.test(t)) score += 10;
      if (/9:16/.test(t)) score += 10;
      if (/\bx1\b/.test(t)) score += 10;
      if (/\bx2\b/.test(t)) score += 10;
      if (/\bx3\b/.test(t)) score += 10;
      if (/\bx4\b/.test(t)) score += 10;
      if (/Nano Banana/i.test(t)) score += 20;
      if (/Image/i.test(t) && /Video/i.test(t)) score += 15;
      if (/credit/i.test(t)) score += 10;

      if (score < 60) continue; // Phải khớp đủ nhiều đặc trưng

      const r = el.getBoundingClientRect();
      // Popup phải có kích thước hợp lý
      if (r.width < 200 || r.width > window.innerWidth * 0.8) continue;
      if (r.height < 200 || r.height > window.innerHeight * 0.8) continue;

      // Ưu tiên element NHỎ NHẤT (gần với popup thật, không phải container bao ngoài)
      const area = r.width * r.height;
      if (best === null || area < bestScore) {
        best = el;
        bestScore = area;
      }
    }
    return best;
  }

  // Click chọn 1 option BÊN TRONG popup setting (giới hạn scope)
  async function clickOptionInPopup(text, popup) {
    if (!popup) return false;
    const target = text.trim();

    // Lượt 1: Tìm element có text khớp CHÍNH XÁC (text node trực tiếp)
    const all = $$('button, [role="button"], [role="option"], [role="menuitem"], [role="menuitemradio"], [role="radio"], [role="tab"], div, span, p, label', popup);
    for (const el of all) {
      if (isInsideExtension(el) || !isVisible(el)) continue;
      // Lấy text trực tiếp của element (chỉ text nodes con trực tiếp, không bao cháu)
      const directText = Array.from(el.childNodes)
        .filter(n => n.nodeType === 3)
        .map(n => n.textContent.trim())
        .join("")
        .trim();
      if (directText === target) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.width < 200 && r.height < 100) {
          // Tìm parent clickable
          const clickable = el.closest('button, [role="button"], [role="option"], [role="menuitem"], [role="menuitemradio"], [role="radio"], [role="tab"]') || el;
          console.log(`[AICOMPLEX] Click option "${target}" via direct-text:`, clickable);
          clickable.click();
          await sleep(300);
          return true;
        }
      }
    }

    // Lượt 2: Tìm element có textContent (toàn bộ) === target và đủ nhỏ
    for (const el of all) {
      if (isInsideExtension(el) || !isVisible(el)) continue;
      const fullText = (el.textContent || "").trim();
      if (fullText === target) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.width < 200 && r.height < 100) {
          const clickable = el.closest('button, [role="button"], [role="option"], [role="menuitem"], [role="menuitemradio"], [role="radio"], [role="tab"]') || el;
          console.log(`[AICOMPLEX] Click option "${target}" via full-text:`, clickable);
          clickable.click();
          await sleep(300);
          return true;
        }
      }
    }

    // Lượt 3: Tìm button/clickable có chứa text này (không nhất thiết bằng nguyên văn) - dùng cho trường hợp button có icon + text
    const clickables = $$('button, [role="button"], [role="option"], [role="menuitem"], [role="menuitemradio"], [role="radio"], [role="tab"]', popup);
    for (const el of clickables) {
      if (isInsideExtension(el) || !isVisible(el)) continue;
      const fullText = (el.textContent || "").trim();
      // Match khi text của button CHỈ là target (có thể có khoảng trắng/newline xung quanh)
      // Ví dụ: button chứa "  16:9  " hoặc "<svg/>16:9" -> textContent = "16:9"
      if (fullText === target) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.width < 200 && r.height < 100) {
          console.log(`[AICOMPLEX] Click option "${target}" via clickable:`, el);
          el.click();
          await sleep(300);
          return true;
        }
      }
    }

    console.warn(`[AICOMPLEX] Không tìm thấy option "${target}" trong popup`);
    return false;
  }

  async function configureFlowSettings() {
    const settingsBtn = findFlowSettingsButton();
    if (!settingsBtn) {
      toast("⚠️ Không tìm thấy ô 'Nano Banana Pro' trên Flow", "error");
      return false;
    }

    console.log("[AICOMPLEX] Click vào nút setting:", settingsBtn);
    // Click vào ô "Nano Banana Pro x4" để mở popup
    settingsBtn.click();
    await sleep(1000);

    // Đợi popup setting xuất hiện (tối đa 5s)
    const popup = await waitFor(() => findOpenSettingsPopup(), 5000, 200);
    if (!popup) {
      toast("⚠️ Popup setting không mở được", "error");
      console.warn("[AICOMPLEX] Không tìm thấy popup sau khi click");
      return false;
    }
    console.log("[AICOMPLEX] Popup setting đã mở:", popup);

    // 1. Chọn tỷ lệ ảnh (16:9 / 4:3 / 1:1 / 3:4 / 9:16)
    console.log(`[AICOMPLEX] Chọn tỷ lệ: ${state.aspect}`);
    const aspectOk = await clickOptionInPopup(state.aspect, popup);
    if (!aspectOk) {
      toast(`⚠️ Không click được tỷ lệ ${state.aspect}`, "error");
    }
    await sleep(400);

    // 2. Chọn số ảnh (x1 / x2 / x3 / x4)
    const countLabel = "x" + state.imageCount;
    console.log(`[AICOMPLEX] Chọn số ảnh: ${countLabel}`);
    const countOk = await clickOptionInPopup(countLabel, popup);
    if (!countOk) {
      toast(`⚠️ Không click được số ảnh ${countLabel}`, "error");
    }
    await sleep(400);

    // 3. Đổi model (nếu khác Nano Banana Pro)
    if (state.model && state.model !== "Nano Banana Pro") {
      console.log(`[AICOMPLEX] Đổi model: ${state.model}`);
      // Trong popup tìm dropdown chứa "Nano Banana Pro"
      const modelDropdowns = $$('button, [role="button"], [role="combobox"]', popup);
      const modelDropdown = modelDropdowns.find(b => /Nano Banana Pro/i.test(b.textContent || ""));
      if (modelDropdown) {
        modelDropdown.click();
        await sleep(600);
        // Sau khi mở dropdown -> tìm option model trong toàn document (vì dropdown menu có thể mở ra ngoài popup)
        const all = $$('[role="option"], [role="menuitem"], li, button, div, span');
        for (const el of all) {
          if (isInsideExtension(el) || !isVisible(el)) continue;
          const t = (el.textContent || "").trim();
          if (t === state.model) {
            const r = el.getBoundingClientRect();
            if (r.width < 300 && r.height < 80) {
              (el.closest('button, [role="option"], [role="menuitem"]') || el).click();
              await sleep(400);
              break;
            }
          }
        }
      } else {
        console.warn("[AICOMPLEX] Không tìm thấy dropdown model");
      }
    }

    // Đóng popup: ESC + click ra ngoài
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 27, which: 27, bubbles: true }));
    await sleep(200);
    document.body.click();
    await sleep(300);
    return true;
  }

  // ==================== ACTIONS ====================
  // Giả lập gõ phím Enter vào ô prompt để Flow gen
  async function pressEnterOnPrompt(promptEl) {
    if (!promptEl) return false;
    promptEl.focus();
    promptEl.click();
    await sleep(150);

    // Dispatch keydown -> keypress -> keyup cho phím Enter
    const enterEvents = ["keydown", "keypress", "keyup"];
    for (const type of enterEvents) {
      const ev = new KeyboardEvent(type, {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true
      });
      promptEl.dispatchEvent(ev);
      await sleep(20);
    }
    return true;
  }

  // Core: load 1 lần (paste ảnh + đợi xong + gõ prompt + chọn setting)
  async function performLoadOnce(customPrompt) {
    const promptEl = findFlowPromptInput();
    if (!promptEl) {
      throw new Error("Không tìm thấy ô prompt Flow");
    }

    // Tab Content MKT: KHÔNG paste ảnh, CHỈ gõ prompt
    const isContentMkt = state.activeTab === "Content MKT";
    if (isContentMkt) {
      const promptText = customPrompt != null ? customPrompt : state.prompt;
      await typeIntoFlow(promptEl, promptText);
      await sleep(400);
      return;
    }

    // Tab Sáng tạo View: chỉ dùng ảnh chính, KHÔNG dùng ref
    const isCreative = state.activeTab === "Sáng tạo View";
    const useRefImage = !isCreative && !!state.refImage;

    // Tổng số ảnh kỳ vọng
    const expectedImages = (state.mainImage ? 1 : 0) + (useRefImage ? 1 : 0);

    // 1. Paste ảnh chính TRƯỚC
    await pasteImageIntoPrompt(state.mainImage, promptEl);
    await sleep(800);

    // 2. Paste ảnh tham chiếu (nếu có và không phải tab Sáng tạo View)
    if (useRefImage) {
      const promptElRef = findFlowPromptInput();
      await pasteImageIntoPrompt(state.refImage, promptElRef);
      await sleep(800);
    }

    // 3. ĐỢI ẢNH UPLOAD XONG 100% (BẮT BUỘC)
    toast(`⏳ Đang chờ ảnh upload xong (${expectedImages} ảnh)...`, "info");
    const imagesReady = await waitForImagesReady(expectedImages, 60000);
    if (!imagesReady) {
      throw new Error(`Ảnh chưa upload xong sau 60s. Có ${countImageThumbnailsInPrompt()}/${expectedImages} ảnh.`);
    }
    toast(`✅ Ảnh đã sẵn sàng (${expectedImages} ảnh)`, "success");
    await sleep(500);

    // 4. Gõ prompt - dùng customPrompt nếu có, không thì dùng state.prompt
    const promptElNow = findFlowPromptInput();
    const promptText = customPrompt != null ? customPrompt : state.prompt;
    await typeIntoFlow(promptElNow, promptText);
    await sleep(400);
  }

  async function loadSettingsToFlow() {
    if (!state.mainImage) {
      toast("Vui lòng tải ảnh chính trước!", "error");
      return;
    }
    const promptEl = findFlowPromptInput();
    if (!promptEl) {
      toast("Không tìm thấy Flow! Hãy mở labs.google/fx trước.", "error");
      return;
    }

    toast("⏳ Đang chuyển dữ liệu sang Flow...", "info");
    try {
      await performLoadOnce();
      toast("✅ Đã load xong! Nhấn Run để chạy.", "success");
    } catch (e) {
      console.error("[AICOMPLEX] Load error:", e);
      toast("Lỗi: " + e.message, "error");
    }
  }

  // Đếm số thumbnail ảnh đang hiển thị trong khu vực ô prompt của Flow
  function countImageThumbnailsInPrompt() {
    const promptEl = findFlowPromptInput();
    if (!promptEl) return 0;

    // Lấy container bao quanh ô prompt (chứa cả ảnh thumbnail + nút setting)
    let container = promptEl.closest("form");
    if (!container) {
      let p = promptEl.parentElement;
      for (let i = 0; i < 6 && p; i++) { container = p; p = p.parentElement; }
    }
    if (!container) return 0;

    const promptRect = promptEl.getBoundingClientRect();
    let count = 0;

    // Tìm các <img> thumbnail trong container - thumbnail thường nhỏ (40-120px)
    const imgs = $$("img", container);
    for (const img of imgs) {
      if (isInsideExtension(img)) continue;
      if (!isVisible(img)) continue;
      const r = img.getBoundingClientRect();
      // Chỉ đếm ảnh nhỏ (thumbnail), không đếm icon/avatar
      if (r.width >= 30 && r.width <= 150 && r.height >= 30 && r.height <= 150) {
        // Phải nằm trong khu vực ô prompt (gần nó)
        if (r.top >= promptRect.top - 100 && r.bottom <= promptRect.bottom + 100) {
          // Phải là ảnh đã load xong (complete + có naturalWidth)
          if (img.complete && img.naturalWidth > 0) {
            count++;
          }
        }
      }
    }

    // Tìm thêm các div có background-image (Flow đôi khi dùng div bg thay vì <img>)
    const divs = $$("div", container);
    for (const div of divs) {
      if (isInsideExtension(div)) continue;
      if (!isVisible(div)) continue;
      const bg = window.getComputedStyle(div).backgroundImage;
      if (bg && bg !== "none" && (bg.includes("url(") || bg.includes("data:"))) {
        const r = div.getBoundingClientRect();
        if (r.width >= 30 && r.width <= 150 && r.height >= 30 && r.height <= 150) {
          if (r.top >= promptRect.top - 100 && r.bottom <= promptRect.bottom + 100) {
            count++;
          }
        }
      }
    }

    return count;
  }

  // Kiểm tra có loading indicator (spinner/skeleton) trong khu vực ô prompt không
  function hasLoadingIndicatorInPrompt() {
    const promptEl = findFlowPromptInput();
    if (!promptEl) return false;
    let container = promptEl.closest("form");
    if (!container) {
      let p = promptEl.parentElement;
      for (let i = 0; i < 6 && p; i++) { container = p; p = p.parentElement; }
    }
    if (!container) return false;

    // Tìm các element có dấu hiệu loading
    const loadingSelectors = [
      '[role="progressbar"]',
      '[aria-busy="true"]',
      '.loading', '.spinner', '.skeleton',
      '[class*="loading" i]', '[class*="spinner" i]', '[class*="skeleton" i]',
      '[class*="progress" i]'
    ];
    for (const sel of loadingSelectors) {
      try {
        const els = $$(sel, container);
        for (const el of els) {
          if (isInsideExtension(el)) continue;
          if (isVisible(el)) return true;
        }
      } catch {}
    }

    // Kiểm tra có animation đang chạy (spinner thường có animation)
    const animated = $$("svg, div", container);
    for (const el of animated) {
      if (isInsideExtension(el)) continue;
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 60 || r.height > 60) continue; // Spinner thường nhỏ
      const style = window.getComputedStyle(el);
      if (style.animationName && style.animationName !== "none") {
        return true;
      }
    }
    return false;
  }

  // Đợi ảnh upload xong 100% vào ô prompt
  async function waitForImagesReady(expectedCount, timeout = 60000) {
    const start = Date.now();
    let stableTicks = 0;
    let lastCount = -1;

    while (Date.now() - start < timeout) {
      const currentCount = countImageThumbnailsInPrompt();
      const loading = hasLoadingIndicatorInPrompt();

      // Đủ số ảnh + không còn loading indicator
      if (currentCount >= expectedCount && !loading) {
        // Đợi count ổn định liên tục 3 lần (1.5s) để chắc chắn
        if (currentCount === lastCount) {
          stableTicks++;
          if (stableTicks >= 3) {
            console.log(`[AICOMPLEX] Ảnh đã sẵn sàng: ${currentCount} thumbnails`);
            return true;
          }
        } else {
          stableTicks = 0;
          lastCount = currentCount;
        }
      } else {
        stableTicks = 0;
        lastCount = currentCount;
      }
      await sleep(500);
    }
    console.warn(`[AICOMPLEX] Hết thời gian chờ ảnh (${timeout}ms). Có ${countImageThumbnailsInPrompt()}/${expectedCount}`);
    return false;
  }

  // ==================== ĐỢI ẢNH KẾT QUẢ MỚI XUẤT HIỆN ====================
  // Khác với waitForImagesReady (đếm thumbnail trong ô prompt),
  // hàm này đếm ảnh KẾT QUẢ ngoài gallery (ảnh AI vừa render xong)
  function countResultImages() {
    return findFlowResultImages().length;
  }

  // Đợi placeholder MỚI xuất hiện (count > baseline) — KHÔNG đợi ảnh gen xong
  // Vì nút re-use đã có sẵn ngay khi placeholder đen render (lúc đang load 12%)
  async function waitForPlaceholderAppeared(baseline, timeout = 20000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (runState.pauseRequested) return false;
      const currentCount = countResultImages();
      if (currentCount > baseline) {
        console.log(`[AICOMPLEX] Placeholder mới đã xuất hiện: ${currentCount} (baseline ${baseline})`);
        return true;
      }
      await sleep(400);
    }
    console.warn(`[AICOMPLEX] Hết thời gian chờ placeholder (${timeout}ms). Count: ${countResultImages()} / baseline ${baseline}`);
    return false;
  }

  // Đợi đến khi:
  //   1. Có ảnh mới (count > baseline)
  //   2. Không còn loading/spinner trong khu vực gallery
  //   3. Count ổn định ≥ 2s (chắc chắn render xong, không phải đang animate)
  // Ngoài ra: pause-aware (user bấm pause → return ngay)
  async function waitForNewResultImage(baseline, timeout = 90000) {
    const start = Date.now();
    let stableSince = 0;
    let lastCount = baseline;

    while (Date.now() - start < timeout) {
      // Cho phép user pause giữa chừng
      if (runState.pauseRequested) {
        console.log("[AICOMPLEX] Pause được yêu cầu khi đang đợi ảnh mới");
        return false;
      }

      const currentCount = countResultImages();
      const stillLoading = hasGalleryLoadingIndicator();

      if (currentCount > baseline && !stillLoading) {
        // Ảnh mới đã xuất hiện và không còn loading
        if (currentCount === lastCount) {
          if (stableSince === 0) {
            stableSince = Date.now();
          } else if (Date.now() - stableSince >= 2000) {
            // Ổn định 2s → chắc chắn render xong
            console.log(`[AICOMPLEX] Ảnh mới đã sẵn sàng: ${currentCount} (baseline ${baseline})`);
            return true;
          }
        } else {
          // Count vẫn đang tăng → reset
          lastCount = currentCount;
          stableSince = 0;
        }
      } else {
        stableSince = 0;
        lastCount = currentCount;
      }
      await sleep(500);
    }
    console.warn(`[AICOMPLEX] Hết thời gian chờ ảnh kết quả mới (${timeout}ms). Count: ${countResultImages()} / baseline ${baseline}`);
    return false;
  }

  // Detect spinner / progress / "Đang tạo..." trong khu vực gallery (ngoài ô prompt)
  function hasGalleryLoadingIndicator() {
    const promptEl = findFlowPromptInput();
    const promptRect = promptEl ? promptEl.getBoundingClientRect() : null;

    // 1. Spinner / progress bar nhìn thấy được
    const spinners = $$('[role="progressbar"], .mat-progress-spinner, .mdc-circular-progress, [class*="spinner"], [class*="loading"], [class*="progress"]');
    for (const s of spinners) {
      if (isInsideExtension(s)) continue;
      if (!isVisible(s)) continue;
      const r = s.getBoundingClientRect();
      // Bỏ qua spinner trong ô prompt (đó là loading của paste ảnh)
      if (promptRect &&
          r.left >= promptRect.left - 5 && r.right <= promptRect.right + 5 &&
          r.top >= promptRect.top - 5 && r.bottom <= promptRect.bottom + 5) continue;
      // Có spinner đang hiện ngoài prompt → Flow đang generate
      return true;
    }

    // 2. Text "Đang tạo..." / "Generating..." / "Loading..."
    const loadingTexts = ["đang tạo", "đang xử lý", "generating", "creating", "processing"];
    const all = $$('span, div, p');
    for (const el of all) {
      if (isInsideExtension(el) || !isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 600 || r.height > 100) continue; // chỉ text nhỏ
      const t = (el.textContent || "").trim().toLowerCase();
      if (t.length > 50) continue; // chỉ text ngắn
      for (const lt of loadingTexts) {
        if (t.includes(lt)) return true;
      }
    }
    return false;
  }

  // State điều khiển vòng lặp Run
  let runState = {
    isRunning: false,
    pauseRequested: false
  };

  // Helper: đợi với khả năng hủy giữa chừng
  async function pausableSleep(ms, checkInterval = 200) {
    const start = Date.now();
    while (Date.now() - start < ms) {
      if (runState.pauseRequested) return;
      await sleep(Math.min(checkInterval, ms - (Date.now() - start)));
    }
  }

  function setRunButtonRunning(isRunning) {
    const btn = $("#aic-run");
    if (!btn) return;
    if (isRunning) {
      btn.classList.add("aic-run-pause-mode");
      btn.querySelector(".aic-action-num").textContent = "⏸";
      btn.querySelector(".aic-action-title").textContent = "Tạm dừng";
      btn.querySelector(".aic-action-sub").textContent = "Bấm để dừng sau lượt hiện tại";
      btn.querySelector(".aic-action-arrow").textContent = "⏸";
    } else {
      btn.classList.remove("aic-run-pause-mode");
      btn.querySelector(".aic-action-num").textContent = "▶";
      btn.querySelector(".aic-action-title").textContent = "Run AI";
      btn.querySelector(".aic-action-sub").textContent = "Tự động load + chạy theo số lượt đã chọn";
      btn.querySelector(".aic-action-arrow").textContent = "▶";
    }
  }

  async function runOnFlow() {
    // Nếu đang chạy → click = yêu cầu pause
    if (runState.isRunning) {
      runState.pauseRequested = true;
      toast("⏸ Đã yêu cầu dừng — sẽ dừng sau lượt hiện tại", "info");
      return;
    }

    // Tab Content MKT không cần ảnh, chỉ cần prompt
    const isContentMkt = state.activeTab === "Content MKT";
    if (!isContentMkt && !state.mainImage) {
      toast("Vui lòng tải ảnh chính trước!", "error");
      return;
    }
    if (isContentMkt && (!state.prompt || !state.prompt.trim())) {
      toast("Vui lòng nhập prompt trước!", "error");
      return;
    }
    const promptEl = findFlowPromptInput();
    if (!promptEl) {
      toast("Không tìm thấy Flow! Hãy mở labs.google/fx trước.", "error");
      return;
    }

    const times = parseInt(state.runCount.replace("x", ""), 10) || 1;
    const isCreative = state.activeTab === "Sáng tạo View";

    // Tab Sáng tạo View: build queue từ các prompt đã tick × số lượt run
    let runQueue = [];
    if (isCreative) {
      const checkedPrompts = state.creativePrompts.filter(p => p.checked);
      if (checkedPrompts.length === 0) {
        toast("Vui lòng tick chọn ít nhất 1 prompt", "error");
        return;
      }
      // Lặp theo thứ tự: prompt1 × N lần, prompt2 × N lần, ...
      for (const p of checkedPrompts) {
        for (let k = 0; k < times; k++) {
          runQueue.push(p.value);
        }
      }
    } else {
      // Mode bình thường: dùng state.prompt, lặp N lần
      for (let k = 0; k < times; k++) {
        runQueue.push(null); // null = dùng state.prompt mặc định
      }
    }

    const totalRuns = runQueue.length;
    if (isCreative) {
      toast(`▶ Bắt đầu: ${runQueue.length / times} prompt × ${times} lượt = ${totalRuns} lần gen`, "info");
    } else {
      toast(`▶ Bắt đầu chạy ${totalRuns} lượt...`, "info");
    }

    runState.isRunning = true;
    runState.pauseRequested = false;
    setRunButtonRunning(true);

    // ===== ATTACH CDP DEBUGGER TRƯỚC KHI BẮT ĐẦU =====
    // Bắt buộc để click nút submit Flow (isTrusted:true)
    // Flow chặn el.click() (isTrusted:false) và giả lập Enter (đen màn hình)
    toast("⏳ Đang kết nối CDP debugger...", "info");
    const cdpOk = await cdpAttach();
    if (!cdpOk) {
      toast("❌ Không kết nối được CDP debugger. Hãy cho phép khi Chrome hỏi, rồi thử lại.", "error");
      runState.isRunning = false;
      runState.pauseRequested = false;
      setRunButtonRunning(false);
      return;
    }
    toast("✅ CDP debugger sẵn sàng", "success");

    let completedCount = 0;
    try {
      for (let i = 0; i < runQueue.length; i++) {
        // Check pause trước mỗi lượt
        if (runState.pauseRequested) {
          toast(`⏸ Đã dừng sau ${completedCount}/${totalRuns} lượt`, "info");
          break;
        }

        const customPrompt = runQueue[i];
        const isFirst = (i === 0);

        try {
          // LƯỢT 1: load setting đầy đủ
          // LƯỢT 2+: Flow đã lưu setting sẵn, chỉ cần click Submit
          if (isFirst || isCreative) {
            toast(`Lượt ${i + 1}/${totalRuns}: đang load setting...`, "info");
            await performLoadOnce(customPrompt);
            await sleep(500);
            if (runState.pauseRequested) {
              toast(`⏸ Đã dừng trước khi gửi lượt ${i + 1}`, "info");
              break;
            }
          }

          // Click nút submit (CDP trusted click)
          const submitted = await clickSubmit();
          if (!submitted) {
            toast(`⚠️ Không thể submit ở lượt ${i + 1}`, "error");
            break;
          }
          completedCount++;
          toast(`✅ Lượt ${i + 1}/${totalRuns} đã gửi`, "success");

          // Đợi 20s trước lượt tiếp theo (Flow tự lưu setting, không cần reuse)
          if (i < runQueue.length - 1) {
            toast(`⏳ Đợi 20s trước lượt tiếp...`, "info");
            await pausableSleep(20000);
          }
        } catch (e) {
          console.error(`[AICOMPLEX] Lỗi ở lượt ${i + 1}:`, e);
          toast(`Lỗi ở lượt ${i + 1}: ${e.message}`, "error");
          break;
        }
      }
      if (!runState.pauseRequested) {
        toast(`🎉 Hoàn tất ${completedCount}/${totalRuns} lượt!`, "success");
      }
    } finally {
      runState.isRunning = false;
      runState.pauseRequested = false;
      setRunButtonRunning(false);
      await cdpDetach();
    }
  }

  // ==================== EVENTS ====================
  function bindEvents(root) {
    buildTabs();
    refreshOptionsForTab(state.activeTab);

    fillSelect($("#aic-runcount"), RUN_COUNTS, state.runCount, false);

    $("#aic-congtrinh").addEventListener("change", e => { slotValues.congTrinh = e.target.value; state.congTrinh = e.target.value; rebuildPrompt(); });
    $("#aic-phongcach").addEventListener("change", e => { slotValues.phongCach = e.target.value; state.phongCach = e.target.value; rebuildPrompt(); });
    $("#aic-boicanh").addEventListener("change", e => { slotValues.boiCanh = e.target.value; state.boiCanh = e.target.value; rebuildPrompt(); });
    $("#aic-anhsang").addEventListener("change", e => { slotValues.anhSang = e.target.value; state.anhSang = e.target.value; rebuildPrompt(); });
    $("#aic-template").addEventListener("change", e => { slotValues.template = e.target.value; state.template = e.target.value; rebuildPrompt(); });
    $("#aic-goccamera").addEventListener("change", e => { slotValues.gocCamera = e.target.value; state.gocCamera = e.target.value; rebuildPrompt(); });
    $("#aic-kientruc").addEventListener("change", e => { slotValues.kienTruc = e.target.value; state.kienTruc = e.target.value; rebuildPrompt(); });
    $("#aic-noithatgc").addEventListener("change", e => { slotValues.noiThatGc = e.target.value; state.noiThatGc = e.target.value; rebuildPrompt(); });
    $("#aic-domau").addEventListener("change", e => { slotValues.doMau = e.target.value; state.doMau = e.target.value; rebuildPrompt(); });
    $("#aic-matbang3d").addEventListener("change", e => { slotValues.matBang3D = e.target.value; state.matBang3D = e.target.value; rebuildPrompt(); });

    $("#aic-runcount").addEventListener("change", e => state.runCount = e.target.value);

    $("#aic-prompt").addEventListener("input", e => {
      const txt = e.target.value;
      let base = txt;
      ["template", "congTrinh", "phongCach", "boiCanh", "anhSang", "gocCamera", "kienTruc", "noiThatGc", "doMau", "matBang3D"].forEach(k => {
        if (slotValues[k]) base = base.split(slotValues[k]).join("");
      });
      basePrompt = base.replace(/,\s*,/g, ",").replace(/^,\s*|,\s*$/g, "").trim();
      state.prompt = txt;
    });

    attachUpload($("#aic-upload-main"), "main");
    attachUpload($("#aic-upload-ref"), "ref");

    $("#aic-donate").addEventListener("click", e => {
      e.stopPropagation();
      openDonateModal();
    });
    $("#aic-min").addEventListener("click", () => {
      state.collapsed = true;
      root.classList.add("aic-collapsed");
      saveState();
    });
    root.querySelector(".aic-mini-icon").addEventListener("click", () => {
      if (state.collapsed) {
        state.collapsed = false;
        root.classList.remove("aic-collapsed");
        saveState();
      }
    });

    makeDraggable(root, root.querySelector(".aic-header"));
    $("#aic-run").addEventListener("click", runOnFlow);
    $("#aic-improve").addEventListener("click", improvePromptWithGemini);
    $("#aic-creative-gen").addEventListener("click", generateCreativePrompts);

    // Upscale 4K: upload ảnh + nút mở trang upscale
    const upscaleUpload = $("#aic-upload-upscale");
    if (upscaleUpload) {
      upscaleUpload.addEventListener("click", () => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "image/*";
        input.addEventListener("change", e => {
          const file = e.target.files[0];
          if (!file) return;
          const reader = new FileReader();
          reader.onload = () => {
            state.upscaleImage = reader.result;
            upscaleUpload.innerHTML = `<img src="${reader.result}" style="max-width:100%;max-height:120px;border-radius:6px;object-fit:contain;">`;
          };
          reader.readAsDataURL(file);
        });
        input.click();
      });
      // Drag & drop
      upscaleUpload.addEventListener("dragover", e => { e.preventDefault(); upscaleUpload.classList.add("dragover"); });
      upscaleUpload.addEventListener("dragleave", () => upscaleUpload.classList.remove("dragover"));
      upscaleUpload.addEventListener("drop", e => {
        e.preventDefault();
        upscaleUpload.classList.remove("dragover");
        const file = e.dataTransfer.files[0];
        if (!file || !file.type.startsWith("image/")) return;
        const reader = new FileReader();
        reader.onload = () => {
          state.upscaleImage = reader.result;
          upscaleUpload.innerHTML = `<img src="${reader.result}" style="max-width:100%;max-height:120px;border-radius:6px;object-fit:contain;">`;
        };
        reader.readAsDataURL(file);
      });
    }

    const upscaleBtn = $("#aic-upscale-btn");
    if (upscaleBtn) {
      upscaleBtn.addEventListener("click", () => {
        window.open("https://upscale.aicomplex.vn/", "_blank");
      });
    }

    // Toggle nút cải thiện theo tab hiện tại (lần đầu)
    toggleImproveBtn(state.activeTab);
    toggleCreativeSection(state.activeTab);
    toggleRefUploadByTab(state.activeTab);
    togglePromptSectionByTab(state.activeTab);
    toggleUpscaleSection(state.activeTab);
  }

  function makeDraggable(panel, handle) {
    let dragging = false, sx = 0, sy = 0, sl = 0, st = 0;
    handle.addEventListener("mousedown", e => {
      if (e.target.closest("button")) return;
      dragging = true;
      sx = e.clientX; sy = e.clientY;
      const r = panel.getBoundingClientRect();
      sl = r.left; st = r.top;
      panel.style.right = "auto";
      panel.style.left = sl + "px";
      panel.style.top = st + "px";
      e.preventDefault();
    });
    document.addEventListener("mousemove", e => {
      if (!dragging) return;
      panel.style.left = (sl + e.clientX - sx) + "px";
      panel.style.top = (st + e.clientY - sy) + "px";
    });
    document.addEventListener("mouseup", () => dragging = false);
  }

  function saveState() {
    try {
      chrome.storage.local.set({
        aicComplexState: {
          collapsed: state.collapsed, activeTab: state.activeTab,
          runCount: state.runCount
        }
      });
    } catch {}
  }

  function loadState(cb) {
    try {
      chrome.storage.local.get("aicComplexState", data => {
        if (data.aicComplexState) Object.assign(state, data.aicComplexState);
        cb();
      });
    } catch { cb(); }
  }

  // ==================== KEY ACTIVATION SYSTEM ====================
  // Firebase Realtime Database URL - PLACEHOLDER, sẽ thay bằng URL thật của user
  function showPanel() {
    let root = document.getElementById("aicomplex-root");
    if (root) { root.style.display = "flex"; return; }

    loadState(() => {
      const r = buildUI();
      bindEvents(r);
      if (state.collapsed) r.classList.add("aic-collapsed");
    });
  }


  function togglePanel() {
    const root = document.getElementById("aicomplex-root");
    if (!root) { showPanel(); return; }
    root.style.display = (root.style.display === "none") ? "flex" : "none";
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.action === "togglePanel") {
      togglePanel();
      sendResponse({ ok: true });
    } else if (msg.action === "improveDone") {
      onImproveDone(msg.text || "");
      sendResponse({ ok: true });
    } else if (msg.action === "improveError") {
      onImproveError(msg.error || "");
      sendResponse({ ok: true });
    } else if (msg.action === "creativeDone") {
      onCreativeDone(msg.text || "");
      sendResponse({ ok: true });
    } else if (msg.action === "creativeError") {
      onCreativeError(msg.error || "");
      sendResponse({ ok: true });
    }
    return true;
  });

  showPanel();
})();
