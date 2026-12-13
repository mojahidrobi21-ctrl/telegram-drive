# Telegram Drive

Google Drive-এর মতো নিজের Drive — ছবি, ভিডিও, গান, ডকুমেন্ট সব ফাইল
automatic আপনার নিজের Telegram bot দিয়ে আপনার private channel-এ save হয়।

**Android ও iPhone দুটোতেই চলে**, আর সব device-এ **একই folder, একই ফাইল**
দেখা যায় — কারণ ফাইলের তালিকা (index) Telegram channel-এই pin করে রাখা থাকে।
Android থেকে upload করলে iPhone-এও দেখা যাবে, iPhone থেকে upload করলেও Android-এ দেখা যাবে।

## কিভাবে চালু করবেন (একবারই)

### ১. Telegram-এর দিকটা তৈরি করুন
1. Telegram-এ **@BotFather** খুলে `/newbot` লিখে একটা bot বানান, token-টা copy করে রাখুন
2. একটা **private channel** বানান (যেমন "Mrdrive Storage")
3. Bot-টাকে channel-এর **admin** করুন — **Manage Messages** চালু রাখুন
4. Channel-এ **test** লিখে একটা message পাঠান

### ২. GitHub-এ তুলুন (free hosting)
1. GitHub-এ নতুন একটা **public repository** বানান, নাম দিন `telegram-drive`
2. এই folder-এর সব ফাইল repository-তে upload করুন
   (token বা গোপন কিছু এখানে নেই — token শুধু আপনার phone-এই থাকে)
3. Repository-র **Settings → Pages**-এ যান
4. **Source: Deploy from a branch**, Branch: **main**, folder: **/ (root)** বেছে **Save** করুন
5. এক-দুই মিনিট পর link তৈরি হবে: `https://আপনার-username.github.io/telegram-drive/`

### ৩. Phone-এ app হিসেবে বসান
- **Android (Chrome):** link-টা খুলুন → menu (⋮) → **Install app / Add to Home screen**
- **iPhone (Safari):** link-টা খুলুন → Share বাটন → **Add to Home Screen**

Home screen-এ **Telegram Drive** icon এসে যাবে, সাধারণ app-এর মতোই খুলবে।

### ৪. Connect করুন (প্রতিটা device-এ একবার)
1. App খুলে **Settings**-এ যান
2. BotFather থেকে copy করা **token** বসান
3. **"Channel খুঁজুন"** চাপুন, আপনার channel-টা বেছে নিন
4. **Test connection**, তারপর **Save করুন**

ব্যস! এবার **+** বাটনে tap করে ফাইল upload করুন।

## জানা দরকার
- একটা ফাইল **সর্বোচ্চ 50MB** পর্যন্ত upload করা যাবে (Telegram bot-এর সীমা)
- 20MB-এর বড় ফাইল app থেকে download নাও হতে পারে — Telegram channel থেকে সরাসরি নামিয়ে নিন
- Channel-এ pin করা **sync file**-টা delete করবেন না — ওতেই সব folder-এর তালিকা থাকে
- Token কাউকে দেবেন না, GitHub-এও তুলবেন না — token শুধু আপনার phone-এর app-এই থাকে
- আগের Muse web app দিয়ে upload করা ফাইল এই app-এর তালিকায় আসবে না
  (ওগুলো channel-এই আছে, Telegram থেকে দেখতে পাবেন) — নতুন upload থেকে সব sync হবে

## Android APK
`android/` folder-এ একই app-এর Android wrapper আছে (WebView shell)।
`android/build-apk.sh` চালালে debug-signed `TelegramDrive.apk` তৈরি হয়,
যেটা phone-এ সরাসরি install করা যায় (Play Store-এর জন্য নয়)।
APK-টাও একই Telegram sync ব্যবহার করে, তাই iPhone-এর app-এর সাথে
একই folder দেখায়।

## Files
- `index.html`, `style.css`, `app.js` — পুরো app (কোনো library লাগে না)
- `manifest.webmanifest`, `sw.js`, `icons/` — install করা যায় এমন PWA হওয়ার জন্য
- `android/` — APK wrapper-এর source
