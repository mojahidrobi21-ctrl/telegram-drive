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

## Link আর Note (project অনুযায়ী সাজানো)
গুরুত্বপূর্ণ link, নথি বা note project folder অনুযায়ী Telegram-এই save রাখা যায় —
বারবার GitHub-এ ঢুকে link খুঁজতে হবে না।

- App-এ **+** বাটনে tap করুন → **🔗 Link যোগ করুন** বা **📝 Note যোগ করুন**
- নাম, link/note লিখে **কোন project folder-এ** রাখবেন বেছে নিন (নতুন project
  হলে আগে Folders থেকে ওই নামে folder বানিয়ে নিন)
- Save চাপলেই link/note-টা **Telegram channel-এ message হিসেবে save** হবে,
  আর folder-এ card হিসেবে দেখাবে — Android ও iPhone দুটোতেই
- Card-এ tap করলে link খোলা, **Copy**, **Share**, **Edit** করা যাবে;
  ⋮ menu থেকে Favourite, অন্য folder-এ নেওয়া, Delete-ও হয়
- ওপরের search-এ নাম, link বা note-এর লেখা দিয়েই খুঁজে পাওয়া যাবে

**Android-এ আরো সহজ:** Chrome/GitHub/যেকোনো app থেকে link-এ **Share** চেপে
**Telegram Drive** বেছে নিলেই app খুলে link-টা বসানো থাকবে — শুধু folder
বেছে Save চাপলেই হয়ে যাবে।

**iPhone-এ:** Safari app-এ share menu থেকে সরাসরি পাঠানোর ব্যবস্থা Apple দেয়
না। Link-টা **copy** করে Telegram Drive খুলুন → **+** → **🔗 Link যোগ করুন**
→ **"Copy করা link বসান"** বাটন চাপুন → folder বেছে Save।


## বড় ফাইল (2GB ভিডিওও চলবে)
Telegram bot একবারে **50MB**-এর বেশি নেয় না, আর download-এর সময় একবারে
**20MB**-এর বেশি দেয় না। তাই বড় ফাইল app নিজে **19MB করে অংশে ভাগ করে**
upload করে, আর download-এর সময় অংশগুলো আবার **জোড়া লাগিয়ে পুরো ফাইলটাই**
দিয়ে দেয়। যেমন 2GB ভিডিও মানে প্রায় **108টা অংশ** — সময় লাগবে আপনার
internet-এর গতির ওপর। Folder-এ ফাইলটা **একটাই** দেখাবে, অংশগুলো শুধু
channel-এর ভেতরে থাকে (channel-এ "Part 3/108" লেখা দেখলে ভয় পাবেন না)।
মাঝপথে internet গেলে বা app বন্ধ হলে, আবার **একই ফাইল বেছে নিলেই**
যে অংশগুলো আগেই গেছে সেগুলো বাদ দিয়ে বাকি অংশ থেকে শুরু হবে।

একসাথে অনেক ফাইল দিলে একটা একটা করে যাবে, আর Telegram "একটু অপেক্ষা করো"
বললে (Too Many Requests) app নিজে অপেক্ষা করে আবার চেষ্টা করবে — আপনার
কিছু করতে হবে না।

## Background upload (app থেকে বের হয়ে গেলেও)
- **Android app (APK):** upload শুরু করে অন্য app-এ গেলেও, **screen বন্ধ
  করলেও upload চলতে থাকবে** — ওপরে notification-এ ফাইলের নাম আর progress
  দেখা যাবে। তবে app-টা **recent থেকে swipe করে পুরোপুরি বন্ধ** করলে বা
  phone restart হলে upload থেমে যাবে; তখন app খুলে একই ফাইল আবার বেছে
  নিলে বাকি অংশ থেকে শুরু হবে। কিছু phone-এর battery saver জোর করে app
  বন্ধ করে দিতে পারে — সেক্ষেত্রে Telegram Drive-কে battery optimization
  থেকে বাদ দিয়ে রাখুন।
- **iPhone (Safari app):** Apple-এর নিয়মে app বন্ধ করলে upload চলতে পারে
  না — এটা কোনো app-ই পারে না। বড় ফাইলের সময় app-টা **খোলা রাখুন**
  (upload-এর সময় screen জেগে থাকবে)। মাঝপথে থামলে আবার একই ফাইল বেছে
  নিলে বাকি অংশ থেকে শুরু হবে।
- **Android Chrome (PWA):** app খোলা বা minimized থাকলে upload চলবে;
  পুরোপুরি বন্ধ করলে থামবে, আবার খুলে একই ফাইল বেছে নিলে resume হবে।

## জানা দরকার
- Channel-এ pin করা **sync file**-টা delete করবেন না — ওতেই সব folder-এর তালিকা থাকে
- Token কাউকে দেবেন না, GitHub-এও তুলবেন না — token শুধু আপনার phone-এর app-এই থাকে
- আগের Muse web app দিয়ে upload করা ফাইল এই app-এর তালিকায় আসবে না
  (ওগুলো channel-এই আছে, Telegram থেকে দেখতে পাবেন) — নতুন upload থেকে সব sync হবে

## Android APK
`android/` folder-এ একই app-এর Android wrapper আছে (WebView shell)।
`android/build-apk.sh` চালালে debug-signed `TelegramDrive.apk` তৈরি হয়,
যেটা phone-এ সরাসরি install করা যায় (Play Store-এর জন্য নয়)।
APK-টাও একই Telegram sync ব্যবহার করে, তাই iPhone-এর app-এর সাথে
একই folder দেখায়। APK-তে background upload (notification সহ) আর বড়
ফাইল সরাসরি **Downloads** folder-এ streaming download-এর সুবিধা আছে।

## Files
- `index.html`, `style.css`, `app.js` — পুরো app (কোনো library লাগে না)
- `manifest.webmanifest`, `sw.js`, `icons/` — install করা যায় এমন PWA হওয়ার জন্য
- `android/` — APK wrapper-এর source

## v2.1 — আগের ফাইল automatic ফিরে আসবে

একই bot আর একই channel দিয়ে Android বা iPhone, যেখান থেকেই connect করুন,
আগের সব ফাইল একই folder-এ automatic ফিরে আসবে। App খুললেই নিজে থেকে
sync হয়; internet ধীর হলে "Sync হচ্ছে…" দেখাবে, ভুল করে 0 ফাইল দেখাবে না।
তালিকা পড়া না গেলে app কোনোভাবেই আগের তালিকা মুছে ফেলবে না।

তবুও ফাইল না দেখলে **Settings → "আগের ফাইল ফিরিয়ে আনুন"** বাটনে tap করুন।
Channel-এর pin করা তালিকা আর backup থেকে ফাইলগুলো ফিরিয়ে আনা হবে।
একটা সীমা: Telegram bot channel-এর পুরনো ইতিহাস পড়তে পারে না, তাই
তালিকার বাইরের খুব পুরনো ফাইল automatic ফিরে নাও আসতে পারে —
ফাইলগুলো channel-এই থাকে, হারায় না।

**Developer:** Mujahid · Telegram: [@Mrobidrive_bot](https://t.me/Mrobidrive_bot)

## v2.2 — iPhone-এ sync ঠিক করা

- App এখন প্রতিবার খুললেই নতুন version আছে কিনা নিজে check করে;
  নতুন version এলে ওপরে **"নতুন version এসেছে"** লেখা আসবে, tap করলেই update।
  Settings-এর **About**-এ version নম্বর দেখা যায় (v2.2 কিনা মিলিয়ে নিন)।
- **খেয়াল করুন:** Safari-তে token বসালে home screen-এর app-এ সেটা থাকে না।
  যেই app ব্যবহার করবেন (home screen-এর icon), সেখানেই token বসাতে হবে।
  Settings-এ লেখা থাকবে এই device/app-এ connect আছে কিনা।
- "Channel খুঁজুন" না পেলে: Telegram শুধু শেষ ২৪ ঘণ্টার খবর রাখে —
  channel-এ এখনই নতুন করে **test** লিখে message পাঠিয়ে আবার চাপুন।
  Channel পাওয়া গেলে app নিজে থেকেই সেটা বেছে নেবে।
- তালিকা নামানোর দুটো পথ রাখা হয়েছে: pin করা sync file, আর তার
  backup হিসেবে channel-এর message-এ রাখা তালিকা — একটা পথ বন্ধ
  থাকলেও অন্যটা দিয়ে আগের ফাইল ফিরে আসবে।
- Sync না হলে Settings-এর **"Sync-এর খবর"** অংশটা screenshot পাঠান
  বা **copy** করে পাঠান — ওখানেই বোঝা যাবে কোথায় আটকাচ্ছে
  (token আছে কিনা, কোন channel, pin করা file পাওয়া গেছে কিনা)।

## v2.3 — iPhone-এ তালিকা না নামলে নিজে নিজে ঠিক হবে

iPhone-এ pin করা sync file-টা নামানো না গেলে app আর শুধু error দেখিয়ে
থামবে না — নিজে থেকে channel-এর সাম্প্রতিক post খুঁজে আগের ফাইলগুলো
ফিরিয়ে আনবে, আর নতুন তালিকা এমনভাবে save করবে যাতে পরের বার
Android/iPhone দুটোতেই ঠিকমতো sync হয়।

Settings-এর **"Sync-এর খবর"**-এ এখন কোন ধাপে আটকেছে আর আসল error-টাও
লেখা থাকবে — screenshot পাঠালেই বোঝা যাবে।

**Update পেতে:** iPhone-এ home screen-এর Telegram Drive খুলুন, ওপরে
"নতুন version এসেছে" এলে tap করুন, না এলে app বন্ধ করে আবার খুলুন।
Settings-এর About-এ **v2.3** লেখা থাকলেই নতুন version চলছে।

## v2.4 — তালিকা আটকে গেলে যে device-এ ফাইল আছে সেখান থেকেই ঠিক হবে

Android app-এও pin করা sync file-টা সরাসরি নামানো যায় না, তাই আগে
Android-এ সব ফাইল থাকলেও তালিকা নতুন করে save হচ্ছিল না, আর iPhone-এ
ফাইল আসছিল না। এখন যে device-এ ফাইলগুলো দেখা যাচ্ছে, সেই device-এ
app খুললেই (বা upload করলেই) app নিজে থেকে তালিকা ঠিক করে দেবে —
তারপর iPhone-এও সব ফাইল automatic চলে আসবে। পুরনো তালিকাটা backup
হিসেবে channel-এই থেকে যাবে, delete হবে না।

**Update পেতে:** Android-এ নতুন APK আগেরটার ওপরে install করে app
খুলুন, এক মিনিট অপেক্ষা করুন। তারপর iPhone-এ Telegram Drive খুলুন।
Settings-এর About-এ **v2.4** লেখা থাকলেই নতুন version চলছে।

## v2.5 — app-এর ভেতরেই Download

প্রতিটা ফাইলে tap করলেই এখন **Download** বাটন পাবেন।

- **Android app:** সব ফাইল সরাসরি Downloads folder-এ নেমে আসবে —
  বড় ফাইল অংশে অংশে নেমে নিজে নিজে জোড়া লেগে পুরো ফাইল হবে।
- **iPhone:** ছোট ফাইল (20MB-এর নিচে) নতুন page-এ খুলবে, সেখান থেকে
  save করুন। বড় ফাইলের জন্য **"Telegram app-এ খুলুন"** বাটন ঠিক
  ফাইলটার জায়গায় নিয়ে যাবে — এক tap-এই download/save।
- এখন থেকে **19MB-এর বড় ফাইল** upload-এর সময়ই অংশে ভাগ হয়ে যাবে,
  তাই ভবিষ্যতের সব বড় video app থেকেই download করা যাবে।
- আগের version-এ একটানা upload হওয়া 20MB-এর বড় ফাইল (যেমন 33MB-এর
  video-টা) Telegram bot app-কে দিতে পারে না — ওগুলো "Telegram app-এ
  খুলুন" বাটন দিয়েই নামাতে হবে। ফাইল channel-এই নিরাপদে আছে।

**Update পেতে:** Android-এ নতুন APK আগেরটার ওপরে install করুন।
iPhone-এ Telegram Drive খুলুন, "নতুন version এসেছে" এলে tap করুন,
না এলে app বন্ধ করে আবার খুলুন। Settings-এর About-এ **v2.5** লেখা
থাকলেই নতুন version চলছে।

## v2.6 — দ্রুত upload + ছবির thumbnail

- **Parallel upload:** এখন একসাথে ৩টা পর্যন্ত ফাইল/অংশ upload হয়
  (আগে একটা একটা করে, মাঝে ১.২ সেকেন্ড করে বিরতি ছিল)। Telegram
  "অপেক্ষা করুন" বললে app নিজে গতি কমিয়ে আবার ধীরে ধীরে বাড়ায়।
- Upload-এর সময় **আসল গতি (MB/s) আর বাকি সময়** দেখা যাবে।
  তবে গতি শেষ পর্যন্ত আপনার internet connection-এর ওপরেই নির্ভর
  করে — connection ধীর হলে upload-ও ধীর হবে।
- **ছবির thumbnail:** Photos-এ tap করলে এখন সব ছবি আসল ছবি সহ
  grid আকারে দেখা যাবে, কোনটা কোন ছবি চেনা যাবে। Videos-এও
  একই grid; নতুন upload করা video-র ছবি (poster) দেখা যাবে,
  পুরনো video-তে play বাটনসহ tile থাকবে। সাম্প্রতিক ফাইলের
  তালিকাতেও ছোট thumbnail দেখা যাবে।

**Update পেতে:** Android-এ নতুন APK আগেরটার ওপরে install করুন।
iPhone-এ Telegram Drive খুলুন, "নতুন version এসেছে" এলে tap করুন,
না এলে app বন্ধ করে আবার খুলুন। Settings-এর About-এ **v2.6** লেখা
থাকলেই নতুন version চলছে।

## v2.7 — app-এর ভেতর থেকে update (Android)

- **আর chat থেকে APK নামাতে হবে না।** নতুন version এলে Android app
  খুললেই ওপরে "নতুন version এসেছে — tap করে Update করুন" লেখা
  আসবে। ওটায় tap করলেই নতুন version download হবে (notification-এ
  progress দেখা যাবে), তারপর Install-এর পর্দা আসবে — শুধু
  **Install** চাপলেই update হয়ে যাবে। Settings-এর
  "App update আছে কিনা দেখুন" বাটন দিয়েও যেকোনো সময় check করা যাবে।
- প্রথমবার Android একবার অনুমতি চাইতে পারে ("Install unknown
  apps") — app নিজেই Settings-এর ঠিক জায়গায় নিয়ে যাবে, অনুমতি
  চালু করে ফিরে এসে আবার Update চাপলেই হবে।
- সৎ কথা: Android-এর নিরাপত্তার জন্য Install বাটনটা একবার
  চাপতেই হবে — Play Store-এর বাইরের app পুরোপুরি automatic
  (silent) update হতে পারে না।
- কারিগরি দিক: `version.json` আর APK-টা base64 text হিসেবে
  (`TelegramDrive.apk.b64`) GitHub Pages-এ থাকে, কারণ এই repo
  প্রকাশের connector শুধু text file push করতে পারে, GitHub release
  বানাতে পারে না। App download করে নিজেই আসল APK বানিয়ে নেয়।
  প্রতি release-এ: APK build → `TelegramDrive.apk.b64` আবার তৈরি →
  `version.json`-এ version/versionCode বাড়ানো → push।

**Update পেতে (শেষবারের মতো হাতে):** Android-এ v2.7 APK আগেরটার
ওপরে install করুন — এরপর থেকে সব update app-এর ভেতর থেকেই হবে।
iPhone-এ আগের মতোই "নতুন version এসেছে" এলে tap করুন। Settings-এর
About-এ **v2.7** লেখা থাকলেই নতুন version চলছে।
