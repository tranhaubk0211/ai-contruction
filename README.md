# AICOMPLEX - Chrome Extension cho Google Flow

Extension hỗ trợ chuyển ảnh, prompt và setting nhanh chóng sang Google Flow (labs.google/fx).

## 📦 Cài đặt

1. Giải nén file `aicomplex-extension.zip` ra một thư mục bất kỳ trên máy.
2. Mở Chrome → vào địa chỉ: `chrome://extensions/`
3. Bật **"Developer mode"** (Chế độ nhà phát triển) ở góc trên bên phải.
4. Click **"Load unpacked"** (Tải tiện ích đã giải nén) → chọn thư mục vừa giải nén.
5. Extension **AICOMPLEX** sẽ xuất hiện trong danh sách. Có thể ghim icon lên thanh công cụ cho tiện.

## 🚀 Cách sử dụng

### Bước 1: Mở Google Flow
- Vào trang Flow của Google: https://labs.google/fx
- Mở dự án bạn muốn làm việc.

### Bước 2: Mở panel AICOMPLEX
- Panel sẽ tự động xuất hiện ở **góc phải màn hình**.
- Nếu không thấy, click vào icon extension trên thanh công cụ Chrome để bật/tắt.
- Có thể nhấn nút **−** ở góc panel để **thu nhỏ về icon AC**, click lại để mở.
- Có thể **kéo thả** panel đi nơi khác bằng cách giữ thanh tiêu đề.

### Bước 3: Cấu hình
1. **Chọn tab**: Ngoại thất / Nội thất / Quy hoạch / MAGIC
2. **Tải ảnh chính** (bắt buộc) và **ảnh tham chiếu** (tùy chọn) — có thể click hoặc kéo thả.
3. **Chọn các option**: Công trình, Phong cách, Bối cảnh, Ánh sáng, Mẫu lời nhắc.
   - Mỗi ô chỉ thêm **1 lệnh duy nhất** vào prompt. Đổi lựa chọn → lệnh cũ bị thay thế.
4. **Cấu hình AI**: Model (Nano Banana Pro / Nano Banana 2), Tỷ lệ ảnh, Số ảnh, Số lượt run.

### Bước 4: Load Settings (nút số 1)
Khi nhấn **Load Settings**, extension sẽ:
- Paste ảnh chính + ảnh tham chiếu vào ô prompt của Flow.
- Giả lập gõ phím từng ký tự để nhập prompt vào Flow.
- Tự động click vào popup setting của Flow để chọn tỷ lệ khung hình, số ảnh, model.

### Bước 5: Run (nút số 2)
Nhấn **Run AI** → extension sẽ tự động click nút Generate của Flow theo đúng số lượt run đã chọn.

## ⚠️ Lưu ý
- Extension chỉ hoạt động trên trang **Google Flow** (labs.google/fx). Trên các trang khác, panel vẫn hiện nhưng nút Load/Run sẽ báo "Không tìm thấy Flow".
- Nếu Google Flow cập nhật giao diện, có thể cần điều chỉnh lại các selector trong file `content.js` (xem các hàm `findFlowPromptInput`, `findFlowSettingsButton`, `findFlowRunButton`).
- Extension không gửi dữ liệu của bạn đi đâu — toàn bộ xử lý chạy local trong trình duyệt.

## 🛠 Cấu trúc file
```
aicomplex-extension/
├── manifest.json       # Khai báo extension
├── background.js       # Service worker xử lý click icon
├── content.js          # Toàn bộ logic UI + tích hợp Flow
├── panel.css           # Styling của panel
├── icons/              # Icon 16/48/128px
└── README.md           # File này
```

## 📞 Tùy chỉnh thêm
Bạn có thể chỉnh sửa danh sách lựa chọn (Công trình, Phong cách, Bối cảnh, Ánh sáng, Mẫu lời nhắc) trong file `content.js` — phần `OPTIONS` và `PROMPT_TEMPLATES` ở đầu file.
