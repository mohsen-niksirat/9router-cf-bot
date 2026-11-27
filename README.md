# 9Router CF Bot ⚡

نسخه **Cloudflare Workers + D1** ربات تلگرام 9Router با **استریم بدون محدودیت ۲۸ ثانیه**، رمزنگاری **AES-256-GCM**، پشتیبانی از **Anthropic Claude / Gemini / OpenAI / Groq / DeepSeek / OpenRouter / Manus / Custom** و Mini App یکپارچه.

## مراحل راه‌اندازی و دیپلوی

```powershell
# 1. نصب وابستگی‌ها
npm install

# 2. لاگین به کلودفلر
npx wrangler login

# 3. ساخت دیتابیس D1 و قرار دادن database_id در wrangler.toml
npm run db:create

# 4. اجرای Migration دیتابیس روی کلودفلر
npm run db:migrate:remote

# 5. تنظیم Secretها
npx wrangler secret put BOT_TOKEN
npx wrangler secret put ENC_SECRET
npx wrangler secret put WEBHOOK_SECRET

# 6. دیپلوی روی کلودفلر
npm run deploy
```

### ست کردن Webhook تلگرام
پس از دیپلوی، آدرس Worker خود (مثلاً `https://ninerouter-cf-bot.YOUR_SUBDOMAIN.workers.dev`) را در دستور زیر قرار دهید:

```powershell
$BOT_TOKEN = "YOUR_BOT_TOKEN"
$WEBHOOK_URL = "https://ninerouter-cf-bot.YOUR_SUBDOMAIN.workers.dev/webhook"
$WEBHOOK_SECRET = "YOUR_WEBHOOK_SECRET"

Invoke-RestMethod "https://api.telegram.org/bot$BOT_TOKEN/setWebhook" -Method Post -ContentType "application/json" -Body (@{
  url = $WEBHOOK_URL
  secret_token = $WEBHOOK_SECRET
  allowed_updates = @("message", "callback_query")
} | ConvertTo-Json)
```
