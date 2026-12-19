# آموزش زبان آلمانی با موحدی — Vercel + Upstash Redis

این نسخه رابط کاربری اصلی را نگه می‌دارد و ثبت‌نام، ورود، ذخیره پیشرفت، تنظیمات دمو و مدیریت کاربران را از طریق API سمت سرور Vercel و فضای ذخیره‌سازی دائمی Upstash Redis انجام می‌دهد. برای اجرای این نسخه به Cloudflare یا Supabase نیازی نیست.

## معماری

- رابط کاربری: `index.html`
- API: `api/[[...route]].js`
- میزبانی و توابع سرور: Vercel
- ذخیره دائمی: Upstash Redis REST API
- نشست: کوکی امضاشده HttpOnly با عمر ۷ روز
- رمزها: scrypt به‌همراه pepper سمت سرور

## متغیرهای محیطی Vercel

این متغیرها را فقط در تنظیمات پروژه Vercel قرار دهید:

- `KV_REST_API_URL`: آدرس REST دیتابیس Upstash Redis
- `KV_REST_API_TOKEN`: توکن محرمانه REST دیتابیس Upstash Redis
- `AUTH_SECRET`: کلید تصادفی و محرمانه برای امضای نشست‌ها
- `PASSWORD_PEPPER`: مقدار محرمانه برای هش رمزها
- `ADMIN_PASSWORD`: رمز اولیه مدیر؛ پس از ورود می‌توان رمزها را از پنل مدیریت تنظیم کرد.
- `DEMO_PASSWORD_HASH` و `RESET_PASSWORD_HASH`: اختیاری؛ در صورت تنظیم باید هش scrypt باشند.

کلیدهای Redis و مقادیر محرمانه نباید در HTML یا مخزن Git قرار بگیرند. متغیرهای `KV_REST_API_URL` و `KV_REST_API_TOKEN` باید برای محیط Production و Preview فعال باشند. برای اجرای محلی، Development را نیز فعال کنید.

## استقرار

پروژه Vercel با نام `izin-deutsch` است. پس از قرارگرفتن فایل‌ها در مخزن متصل‌شده، Vercel با هر push به شاخه production به‌صورت خودکار deploy می‌کند. بعد از انتشار، مسیر `GET /api/health` باید پاسخ `{ "ok": true, "storage": "redis" }` بدهد.

## API

- `GET /api/health`
- `POST /api/auth/register`
- `POST /api/auth/login`
- `POST /api/auth/admin`
- `POST /api/auth/logout`
- `GET /api/auth/me`
- `GET|PUT /api/state`
- `GET /api/settings/demo`
- `GET|PUT /api/admin/settings/demo`
- `GET|POST /api/admin/users`
- `PATCH|DELETE /api/admin/users/:id`
- `POST /api/security/verify-demo`
- `POST /api/security/verify-reset`
- `POST /api/admin/passwords`

## ساختار کلیدهای Redis

داده‌ها با پیشوند `izin:` ذخیره می‌شوند. رکوردهای کاربر، مجموعه شناسه‌ها، ایندکس سریال و نام و تنظیمات مدیر جدا نگهداری می‌شوند. هیچ کلید یا رمز Redis به مرورگر ارسال نمی‌شود.
