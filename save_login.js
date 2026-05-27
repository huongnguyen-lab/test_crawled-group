const { chromium } = require('playwright');
const fs = require('fs');

async function saveLogin() {
    console.log('--- 🚀 Đang khởi động trình duyệt... ---');
    
    // Mở trình duyệt có giao diện, chậm lại một chút cho giống người thật
    const browser = await chromium.launch({ 
        headless: false, 
        slowMo: 50 
    });

    // Thiết lập User Agent để "giả danh" trình duyệt Chrome bình thường
    const context = await browser.newContext({
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
    });

    const page = await context.newPage();

    try {
        console.log('--- 🌐 Đang mở Facebook... ---');
        await page.goto('https://www.facebook.com/', { waitUntil: 'networkidle' });

        console.log('------------------------------------------------------------');
        console.log('👉 BÉ ƠI, NHÌN VÀO CỬA SỔ TRÌNH DUYỆT VỪA HIỆN RA NHÉ!');
        console.log('1. Bé tự nhập Email và Mật khẩu của bé vào đó.');
        console.log('2. Nếu FB bắt xác minh (OTP/Hình ảnh), bé cứ làm xong hết đi.');
        console.log('3. ĐỢI ĐẾN KHI THẤY TRANG CHỦ (NEWSFEED) HIỆN RA.');
        console.log('------------------------------------------------------------');

        // Đợi bé đăng nhập trong vòng tối đa 5 phút
        // Tool sẽ tự nhận diện khi nào nút "Tìm kiếm" hoặc "Trang chủ" xuất hiện
        await page.waitForSelector('div[role="search"], a[aria-label="Facebook"]', { timeout: 300000 });

        console.log('--- 🔑 Đã vào được trang chủ! Đang tiến hành lưu chìa khóa... ---');
        
        // Đợi thêm 3 giây cho mọi thứ ổn định
        await page.waitForTimeout(3000);

        // LƯU TRẠNG THÁI ĐĂNG NHẬP
        await context.storageState({ path: 'storageState.json' });
        
        console.log('✅ CHÚC MỪNG BÉ! Đã tạo xong file storageState.json.');
        console.log('Giờ bé có thể tắt cái này và bắt đầu dùng các script cào Group rồi.');

    } catch (error) {
        console.error('❌ Quá thời gian hoặc có lỗi xảy ra:', error.message);
        console.log('Bé hãy thử chạy lại lệnh này một lần nữa nhé.');
    } finally {
        // Đợi một chút rồi mới đóng trình duyệt
        await page.waitForTimeout(2000);
        await browser.close();
    }
}

saveLogin();