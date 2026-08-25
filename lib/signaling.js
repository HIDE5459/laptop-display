// WebRTC シグナリングサーバー本体。
// CLI (server.js) と Electron アプリ (main.js) の両方から使う。
// 映像はブラウザ/アプリ同士が P2P で直接やり取りするため、ここは
// 接続の仲介(オファー/アンサー/ICE の中継)と静的ファイル配信のみを行う。

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer } = require('ws');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function lanAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
}

// onPeerChange(peers) は sender/receiver の接続状態が変わるたびに呼ばれる。
// onInput(msg) は受信側から送られてくる入力イベントを受け取る
// (送信側の画面へ転送するのではなく、こちらで処理する)。
function startSignaling({ port, publicDir, onPeerChange, onInput }) {
  const server = http.createServer((req, res) => {
    let urlPath = req.url.split('?')[0];
    if (urlPath === '/') urlPath = '/receiver.html';
    const filePath = path.join(publicDir, path.normalize(urlPath));
    if (!filePath.startsWith(publicDir)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404);
        return res.end('Not Found');
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
      res.end(data);
    });
  });

  // 送信側は 1 接続、受信側は複数(id で区別)。sender→receiver のメッセージは
  // msg.peer で宛先を選び、receiver→sender には出どころの id を付けて渡す。
  let sender = null;
  let nextId = 1;
  const receivers = new Map(); // id -> ws
  // 受信側が申告してきた画面サイズ(送信側の仮想ディスプレイ解像度の決定に使う)。
  // 複数いるときは最初に画面情報をくれた受信側を採用する。
  const receiverScreen = () => {
    for (const ws of receivers.values()) if (ws._screen) return ws._screen;
    return null;
  };
  const notify = () => {
    if (onPeerChange) {
      onPeerChange({
        sender: !!sender,
        receiver: receivers.size > 0,
        receivers: receivers.size,
        receiverScreen: receiverScreen(),
      });
    }
  };
  const sendTo = (ws, obj) => {
    if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
  };

  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => {
    let role = null;
    let id = null;

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }

      if (msg.type === 'hello' && (msg.role === 'sender' || msg.role === 'receiver')) {
        role = msg.role;
        if (role === 'sender') {
          if (sender && sender !== ws) sender.close();
          sender = ws;
        } else {
          id = nextId++;
          receivers.set(id, ws);
          if (msg.display && msg.display.native && msg.display.native.w > 0) {
            ws._screen = msg.display;
          } else if (msg.screen && msg.screen.w > 0 && msg.screen.h > 0) {
            // 画面情報を取れないブラウザ版などからの接続
            ws._screen = { native: { w: msg.screen.w, h: msg.screen.h }, modes: [] };
          }
        }
        notify();
        // 受信側が現れたことを送信側へ知らせ、オファー作成のきっかけにする
        if (role === 'receiver') sendTo(sender, { type: 'receiver-ready', peer: id });
        return;
      }

      // 入力イベントは相手に転送せず、Mac 側で再現する
      if (msg.type === 'input' && role === 'receiver') {
        if (onInput) onInput(msg);
        return;
      }

      if (role === 'receiver') {
        // 出どころを付けて送信側へ。answer / ice / receiver-ready が通る
        sendTo(sender, Object.assign({}, msg, { peer: id }));
      } else if (role === 'sender') {
        if (msg.peer != null) sendTo(receivers.get(msg.peer), msg);
        else for (const r of receivers.values()) sendTo(r, msg); // sender-ready など
      }
    });

    ws.on('close', () => {
      if (role === 'sender' && sender === ws) {
        sender = null;
        notify();
        for (const r of receivers.values()) sendTo(r, { type: 'peer-left' });
      } else if (role === 'receiver' && receivers.get(id) === ws) {
        receivers.delete(id);
        notify();
        sendTo(sender, { type: 'peer-left', peer: id });
      }
    });
  });

  server.listen(port);
  return { server, lanAddresses };
}

module.exports = { startSignaling, lanAddresses };
