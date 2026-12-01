<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://ai.google.dev/static/site-assets/images/share-ais-513315318.png" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/afa08ab2-2d97-46a6-9fb8-0883c72453bb

## Run Locally

**Prerequisites:**  Node.js


1. Install dependencies:
   `npm install`
2. Set the `GEMINI_API_KEY` in [.env.local](.env.local) to your Gemini API key
3. Run the app:
   `npm run dev`

## 音乐 app：网易云 / QQ 音乐

- 账户页 / 资料库页可以扫码登录网易云音乐、QQ 音乐，查看账号歌单、播放、导入资料库；「识别歌单链接」粘贴分享链接即可导入公开歌单；搜索页可切换「资料库 / 网易云 / QQ 音乐 / 试听」。
- 服务端接口在 `server/music/`（Express 里挂在 `/api/mp/:action`；Vercel 用 `api/mp/[action].ts`，Netlify 用 `netlify/functions/mp.ts`（见 `netlify.toml`），三边共用同一份实现）。登录 cookie 只存在浏览器的 IndexedDB 里，随请求带给服务端转发，服务端不保存。
- 服务器在海外时网易云可能拒绝请求，可在环境变量里设 `MUSIC_REAL_IP`（见 `.env.example`）。
- 这些是第三方平台的非公开接口，平台改版后可能需要跟进；没有音源时播放器会依次尝试另一个平台、30 秒试听。
