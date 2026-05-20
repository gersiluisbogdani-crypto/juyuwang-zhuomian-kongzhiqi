const { app, BrowserWindow } = require('electron');

async function run() {
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      contextIsolation: false,
      nodeIntegration: false
    }
  });

  await window.loadURL('data:text/html,<html><body>webrtc-smoke</body></html>');

  const result = await window.webContents.executeJavaScript(`
    (async () => {
      function serializeDescription(description) {
        return { type: description.type, sdp: description.sdp };
      }

      function serializeCandidate(candidate) {
        return candidate && typeof candidate.toJSON === 'function'
          ? candidate.toJSON()
          : candidate;
      }

      const a = new RTCPeerConnection({ iceServers: [] });
      const b = new RTCPeerConnection({ iceServers: [] });
      const channel = a.createDataChannel('smoke');
      const opened = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('data channel timeout')), 5000);
        channel.onopen = () => {
          clearTimeout(timer);
          resolve(true);
        };
      });

      a.onicecandidate = (event) => {
        if (event.candidate) {
          b.addIceCandidate(new RTCIceCandidate(serializeCandidate(event.candidate)));
        }
      };
      b.onicecandidate = (event) => {
        if (event.candidate) {
          a.addIceCandidate(new RTCIceCandidate(serializeCandidate(event.candidate)));
        }
      };

      const offer = await a.createOffer();
      await a.setLocalDescription(offer);
      await b.setRemoteDescription(new RTCSessionDescription(serializeDescription(a.localDescription)));
      const answer = await b.createAnswer();
      await b.setLocalDescription(answer);
      await a.setRemoteDescription(new RTCSessionDescription(serializeDescription(b.localDescription)));
      await opened;

      a.close();
      b.close();
      return 'ok';
    })();
  `);

  console.log(result);
  await window.close();
  app.quit();
}

app.whenReady().then(run).catch((error) => {
  console.error(error);
  app.exit(1);
});
