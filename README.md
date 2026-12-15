# Baileys-Lite

<p align="left">
  <a href="https://www.npmjs.com/package/@hiroosy/baileys-lite"><img height="25" alt="npm version" src="https://img.shields.io/npm/v/@hiroosy/baileys-lite?color=CB3837&style=for-the-badge&logo=npm" /></a>
  <a href="https://www.npmjs.com/package/@hiroosy/baileys-lite"><img height="25" alt="npm package size" src="https://img.shields.io/npm/unpacked-size/@hiroosy/baileys-lite?label=size&color=2F855A&style=for-the-badge&logo=npm" /></a>
  <img height="25" alt="node version" src="https://img.shields.io/badge/NodeJS_>=18-000000.svg?&style=for-the-badge&logo=node.js&logoColor=green" />
</p>

**High-Performance Javascript Baileys**, built for high-scalability workloads, built-in modules, multi-session operation, and full user configurability.

| Feature | Baileys-Lite | Whiskeysockets |
| --- | --- | --- |
| RAM usage | 80 mb | 150mb+ |
| Call | Yes | No |
| Ping | 8 ms | 200 ms |
| Multi sessions limit | 100+, still fast | 2-10, slow |
| LID/PN/Username | Yes, all | Only LID and PN |
| SQL session | Yes | No |
| Node required | >=18 | >=20 |

---

## Install

```bash
npm install @hiroosy/baileys-lite
```

## Project Structure

```
packages/
  baileys/     socket, auth state, messages, binary codec, WAM, utilities
  core/        crypto, curve25519, cache, logger, SQL auth store, audio and image helpers
  libsignal/   Signal protocol: sessions, ciphers, key helpers
  proto/       WhatsApp protobuf schema (WAProto)
  voip/        voice calls, group calls, and call links
  ffmpeg/      pure JavaScript media probe, decode and transcode
```

`@hiroosy/baileys-lite` loads `packages/baileys`, and `@hiroosy/baileys-lite/voip` loads `packages/voip`.

## Quick Start

```javascript
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  extractMessageContent
} from '@hiroosy/baileys-lite'

const PHONE_NUMBER = '' // '628123456789' = pairing code
const PAIR_CODE = ''    // optional custom 8-char code

const start = async () => {
  const { state, saveCreds } = await useMultiFileAuthState('./session')

  const sock = makeWASocket({
    auth: state,
    printQRInTerminal: !PHONE_NUMBER,
    syncFullHistory: false
  })

  sock.ev.on('creds.update', saveCreds)

  let pairingRequested = false
  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && PHONE_NUMBER && !pairingRequested) {
      pairingRequested = true
      try {
        console.log('Pairing code:', await sock.requestPairingCode(PHONE_NUMBER, PAIR_CODE || undefined))
      } catch (err) {
        console.error('Could not request a pairing code:', err.message)
      }
    }

    if (connection === 'open') console.log('Connected as', sock.user?.id)

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        return console.log('Logged out. Delete ./session and run again to link a new device.')
      }
      if (code === DisconnectReason.connectionReplaced) {
        return console.log('This session was opened somewhere else. Not reconnecting.')
      }
      console.log(`Connection closed (${code}), reconnecting...`)
      setTimeout(start, 1000)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return
    for (const m of messages) {
      if (m.key.fromMe || !m.message) continue
      const content = extractMessageContent(m.message)
      const text = content?.conversation || content?.extendedTextMessage?.text
      if (text === '!ping') {
        await sock.sendMessage(m.key.remoteJid, { text: 'pong' }, { quoted: m }).catch(console.error)
      }
    }
  })
}

start()
```

- **QR:** leave `PHONE_NUMBER` empty and scan it from *Linked devices* → *Link a device*.
- **Pairing code:** set `PHONE_NUMBER`, choose *Link with phone number instead*, type the code.
- **Custom pairing code:** set `PAIR_CODE` to any 8 characters. Empty gives a random one.

Send `!ping` from another number and the bot answers `pong`. The login is saved in `./session`, so keep it private and out of git.

<details> <summary>Common options</summary>

| Option | Default | Notes |
|---|---|---|
| `auth` | – | Required. `state` from an auth helper. |
| `browser` | `Browsers.macOS('Chrome')` | Device name in *Linked devices*. Also `Browsers.ubuntu()`, `.windows()`, `.appropriate()`. |
| `printQRInTerminal` | `false` | Print every QR in the terminal. `qr` is always emitted in `connection.update`. |
| `qrTimeout` | `60000`, then `20000` | How long each QR stays valid. |
| `syncFullHistory` | `true` | `false` is lighter for bots. |
| `markOnlineOnConnect` | `true` | `false` keeps notifications on your phone. |
| `connectTimeoutMs` | `20000` | Timeout of the opening handshake. |
| `keepAliveIntervalMs` | `30000` | Ping interval. |
| `defaultQueryTimeoutMs` | `60000` | Timeout of a server request. |
| `getMessage` | returns `undefined` | Return the stored message for a key so retries and poll votes can be decrypted. |
| `disableStickyRouting` | `false` | `true` stops sending `ED` in the URL and the `sticky_routing` cookie. |
| `waWebSocketUrl` | `wss://web.whatsapp.com/ws/chat` | Custom endpoint only. |
| `logger` | built-in | A pino-style logger. |

</details>

<details> <summary>Session Type Choices </summary>

All helpers return `{ state, saveCreds }`, so they are interchangeable.

```javascript
import { useMultiFileAuthState, useSingleFileAuthState, useSqliteAuthState } from '@hiroosy/baileys-lite'

const a = await useMultiFileAuthState('./session')             // one file per key
const b = await useSingleFileAuthState('./session.json')       // one file, flushed in batches
const c = await useSqliteAuthState({ dbPath: './session.db' }) // native SQL store, best for many sessions
```

</details>

<details> <summary>Disconnect Status</summary>

`lastDisconnect.error.output.statusCode` matches `DisconnectReason`:

| Code | `DisconnectReason` | Meaning |
|---|---|---|
| `401` | `loggedOut` | Device removed or session invalid. Delete the session and link again. |
| `440` | `connectionReplaced` | Opened somewhere else. Do not reconnect. |
| `515` | `restartRequired` | Normal after pairing. Reconnect. |
| `428` / `408` | `connectionClosed` / `connectionLost` / `timedOut` | Network drop. Reconnect. |
| `500` | `badSession` | Server rejected the stream. Reconnect. |

When the server closes the socket, `lastDisconnect.error.data` has `wsCode` and `wsReason`.

</details>

---

## SendMessage

<details> <summary>Basic</summary>

```javascript
await sock.sendMessage(jid, { text: 'Hello there!' })

await sock.sendMessage(jid, { text: 'Hi @6281234567890', mentions: ['6281234567890@s.whatsapp.net'] }, {
  quoted: m,
  ephemeralExpiration: 86400
})

await sock.sendMessage(jid, { react: { text: '👍', key: m.key } })

await sock.sendMessage(jid, {
  contacts: { contacts: [{ displayName: 'HirooSy', vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:HirooSy\nTEL;type=CELL:+6281234567890\nEND:VCARD' }] }
})
```

</details>

<details> <summary>Media</summary>

```javascript
await sock.sendMessage(jid, { image: { url: './photo.jpg' }, caption: 'Nice view' })
await sock.sendMessage(jid, { video: { url: './clip.mp4' }, caption: 'Clip', gifPlayback: false })
await sock.sendMessage(jid, { audio: { url: './voice.ogg' }, ptt: true })
await sock.sendMessage(jid, { document: { url: './file.pdf' }, mimetype: 'application/pdf', fileName: 'file.pdf' })
await sock.sendMessage(jid, { sticker: { url: './sticker.webp' } })

// viewOnce (image/video/audio), video note, spoiler
await sock.sendMessage(jid, { image: { url: './photo.jpg' }, viewOnce: true })
await sock.sendMessage(jid, { video: { url: './clip.mp4' }, ptv: true })
await sock.sendMessage(jid, { image: { url: './surprise.jpg' }, caption: 'Peekaboo', spoiler: true })

// album
await sock.sendMessage(jid, {
  album: [
    { image: { url: './1.jpg' } },
    { image: { url: './2.jpg' } },
    { video: { url: './clip.mp4' } }
  ]
})
```

</details>

<details> <summary>Location</summary>

```javascript
await sock.sendMessage(jid, { location: { degreesLatitude: -6.2088, degreesLongitude: 106.8456, name: 'Monas' } })
```

</details>

<details> <summary>Product</summary>

```javascript
await sock.sendMessage(jid, {
  businessOwnerJid: '1234567890@s.whatsapp.net',
  image: { url: './mouse.png' },
  product: {
    title: 'Wireless Mouse',
    description: 'Ergonomic, 2.4GHz',
    currencyCode: 'USD',
    priceAmount1000: 19990, // $19.99
    retailerId: 'sku-001'
  }
})
```

</details>

<details> <summary>Carousel</summary>

```javascript
// card header: image, video or product only
await sock.sendMessage(jid, {
  text: 'Check out our new arrivals:',
  footer: 'HirooSy',
  cards: [
    { image: { url: './item-a.jpg' }, title: 'Item A', caption: 'New in stock', nativeFlow: [{ text: 'View', id: 'view_a' }] },
    { video: { url: './item-b.mp4' }, title: 'Item B', caption: 'Limited edition', nativeFlow: [{ text: 'View', id: 'view_b' }] },
    {
      businessOwnerJid: '1234567890@s.whatsapp.net',
      product: { title: 'Wireless Mouse', productImage: { url: './mouse.png' } },
      title: 'Wireless Mouse',
      caption: '$19.99',
      nativeFlow: [{ text: 'Buy Now', id: 'buy_mouse' }]
    }
  ]
})
```

</details>

<details> <summary>NativeFlow Button</summary>

```javascript
await sock.sendMessage(jid, {
  text: 'Choose one:',
  footer: 'HirooSy',
  nativeFlow: [
    { text: '👋🏻 Yes', id: 'yes_1' },
    { text: '📞 Call', call: '628123456789' },
    { text: '📋 Copy', copy: 'PROMO123' },
    { text: '🌐 Source', url: 'https://example.com' },
    {
      text: '📋 Select',
      sections: [{ title: '✨ Section 1', rows: [{ title: '🏷️ Coupon', id: 'coupon_code' }] }]
    }
  ]
})

// media header: use caption instead of text (image, video, document, location, product)
await sock.sendMessage(jid, {
  image: { url: './promo.jpg' },
  title: 'Flash Sale',
  caption: 'Up to 50% off today only',
  footer: 'HirooSy',
  nativeFlow: [
    { text: 'Shop Now', url: 'https://shop.example.com' },
    { text: 'Copy Code', copy: 'SALE50' }
  ]
})

// widget (A2UI): can be combined with buttons, or use nativeFlow: [] for none
await sock.sendMessage(jid, {
  text: 'Widget demo',
  footer: 'A2UI Showcase',
  nativeFlow: [{ text: '🌐 Source', url: 'https://example.com' }],
  widget: {
    align: 'center',
    fallback: 'Widget cannot be loaded on this device', // optional
    items: [
      { text: 'Welcome to the Widget Demo', variant: 'title' }, // title | body | caption
      { text: 'This is a longer description.', variant: 'body' },

      { icon: 'info' },
      { icon: 'warning', style: 'symbol' },
      { icon: 'favorite', native: true },

      { image: 'https://example.com/banner.jpg', variant: 'header', fit: 'cover', description: 'Promo banner' },
      { video: 'https://example.com/preview.mp4' },
      { audio: 'https://example.com/audio.mp3', description: 'Listen to this audio' },

      { divider: 'horizontal' }, // or 'vertical'
      { button: 'Open Website', url: 'https://example.com', variant: 'primary' },

      { input: 'name', label: 'Enter your name', value: '', variant: 'shortText' }, // or 'longText'
      { input: 'email', label: 'Email', validationRegexp: '^[^@]+@[^@]+\\.[^@]+$' },
      { checkbox: 'I agree to the terms & conditions', value: false },
      { choice: ['Red', 'Green', 'Blue'], label: 'Favorite color', variant: 'mutuallyExclusive', displayStyle: 'chips', filterable: true },
      { choice: [{ label: 'Option A', value: 'a' }, { label: 'Option B', value: 'b' }], label: 'Multi-select', variant: 'multipleSelection', value: ['a'] },
      { slider: 100, min: 0, value: 50, label: 'Volume' }, // slider = max value
      { datetime: true, label: 'Pick a date', enableDate: true, enableTime: false },

      { row: [{ text: 'Left' }, { text: 'Center' }, { text: 'Right' }], justify: 'space-between', align: 'center' },
      { column: [{ text: 'Row 1' }, { text: 'Row 2' }], justify: 'start', align: 'stretch' },
      { list: [{ text: '• First item' }, { text: '• Second item' }], direction: 'vertical' }
    ]
  }
})
```

</details>

<details> <summary>Legacy Button</summary>

```javascript
// old format, prefer nativeFlow
await sock.sendMessage(jid, {
  text: 'Choose one:',
  footer: 'HirooSy',
  templateButtons: [
    { text: 'Reply', id: 'r1' },
    { text: 'Visit', url: 'https://example.com' },
    { text: 'Call', call: '+6281234567890' }
  ]
})
```

</details>

<details> <summary>Button/List Replies</summary>

```javascript
// send a reply as if a user tapped a button
await sock.sendMessage(jid, { buttonReply: { id: 'yes_1', displayText: 'Yes' }, type: 'plain' })
await sock.sendMessage(jid, { listReply: { id: 'row1', title: 'Row 1', description: 'desc' } })
await sock.sendMessage(jid, { flowReply: { name: 'single_select', paramsJson: JSON.stringify({ id: 'row1' }) } })
```

</details>

<details> <summary>Poll</summary>

```javascript
await sock.sendMessage(jid, {
  poll: { name: 'Favorite language?', values: ['JavaScript', 'Python', 'Rust'], selectableCount: 1, canAddOption: true }
})

// quiz polls: newsletter only, need correctAnswer
await sock.sendMessage(newsletterJid, {
  poll: { name: 'Capital of Japan?', values: ['Tokyo', 'Osaka'], pollType: 1, correctAnswer: 'Tokyo' }
})

// final tally of a poll you created
await sock.sendMessage(jid, {
  pollResult: { name: 'Favorite language?', votes: [{ name: 'JavaScript', voteCount: 12 }, { name: 'Python', voteCount: 9 }] }
})
```

Votes arrive as `update.pollUpdates` and added options as `update.message` (with the new option appended) through `messages.update`, already decrypted. This needs `getMessage` to return the stored poll message with its `messageContextInfo.messageSecret`.

```javascript
sock.ev.on('messages.update', async updates => {
  for (const { key, update } of updates) {
    if (update.pollUpdates) {
      const poll = await getMessage(key)
      const tally = getAggregateVotesInPollMessage({ message: poll, pollUpdates: update.pollUpdates })
    }
  }
})
```

</details>

<details> <summary>AI Rich</summary>

```javascript
await sock.aiRich()
  .setTitle('Ai Rich Message')
  .addText('[HyperLink](https://example.com)\nCitation [](https://example.com)')
  .addImage('https://example.com/image.png')
  .addCode('javascript', `console.log('Hello World')`)
  .addHtml(['<html>Hello world</html>', 'Block 1'], ['<html>Hi twin</html>', 'Block 2'])
  .addTable([
    ['Name', 'HirooSy'],
    ['Bio', 'Im developer'],
    ['Age', '67']
  ])
  .addSource([['https://example.com/favicon.ico', 'https://example.com', 'Source']])
  .addTip('Tip Text')
  .addSuggest(['Continue', 'Cancel'])
  .send(jid, { quoted: m })

// animated progress
await sock.aiRich()
  .addProcess('Loading...')
  .send(jid)

// shorthand without the builder
await sock.sendMessage(jid, {
  aiRich: { title: 'Assistant', text: 'Here is what I found:', table: [['Name', 'Score'], ['Alice', '90']] }
})
```

**Bypass download:** enabled by default for both `send()` and `sock.sendMessage(jid, { aiRich })`. The message edits itself right after sending, so the client renders the rich response without having to download it first. Pass `bypassDownload: false` in the options to turn it off. It only runs for messages that carry a rich response. If the edit fails, the error is thrown with `error.relayedKey` set to the key of the message that was already sent.

<details> <summary align=center>All AiRich Methods</summary>

| Method | Purpose |
| --- | --- |
| `setTitle(title)` | Disclaimer label shown on the message |
| `setFooter(footer)` | Trailing metadata text block |
| `setContextInfo(obj)` | Merges extra fields into `contextInfo` |
| `addText(text, opts?)` | Markdown text. Extracts `[text](url)` links, `[](url)` citations, `[text\|w\|h](<url>)` LaTeX |
| `addCode(language, code)` | Syntax-highlighted code block |
| `addTable(rows, opts?)` | `[[header...], [row...], ...]` array of strings |
| `addImage(image)` | `string \| Buffer \| array`, shown as a grid |
| `addVideo(video)` | `string \| Buffer \| { url, mimeType?, duration? } \| array` |
| `addSource(sources)` | `[icon, url, text][]` source cards |
| `addProduct(data)` | Product card, or an array for a carousel |
| `addPost(data)` | Social-post card, or an array for a carousel |
| `addReels(data)` | Reel card, or an array |
| `addTip(text)` | Small tip line |
| `addSuggest(suggestion, opts?)` | Follow-up suggestion pill |
| `addProcess(title)` | In-progress status indicator |
| `addHtml(...)` | One inline HTML block, or `[html, title]` pairs rendered as consecutive blocks with the title above each |
| `build(opts?)` | Build the raw content without sending |
| `buildEdit(jid, key, message)` | Builds the edit payload used by bypass download |
| `send(jid, opts?)` | Sends the message. `opts.bypassDownload` (default `true`) sends the follow-up edit. Other options go to `sendMessage` |

</details>

</details>

<details> <summary>Sticker</summary>

```javascript
await sock.sendMessage(jid, { sticker: { url: './sticker.webp' } })

// sticker pack: needs sharp or @napi-rs/image, max 60, cover required
await sock.sendMessage(jid, {
  stickers: [{ data: { url: './s1.webp' } }, { data: { url: './s2.webp' } }],
  cover: { url: './cover.webp' },
  name: 'My Sticker Pack',
  publisher: 'HirooSy'
})
```

</details>

<details> <summary>Message Actions</summary>

```javascript
await sock.sendMessage(jid, { pin: m.key, type: 1, time: 86400 }) // type: 0 unpin, 1 pin
await sock.sendMessage(jid, { keep: m.key, type: 1 })             // type: 0 remove, 1 keep
await sock.sendMessage(jid, { text: 'Updated text', edit: m.key })
await sock.sendMessage(jid, { delete: m.key })

// group only: disappearing messages
await sock.sendMessage(groupJid, { disappearingMessagesInChat: true })   // 7 days
await sock.sendMessage(groupJid, { disappearingMessagesInChat: 86400 })  // custom seconds
await sock.sendMessage(groupJid, { disappearingMessagesInChat: false })  // off
```

</details>

<details> <summary>Event</summary>

```javascript
await sock.sendMessage(jid, {
  event: { name: 'Team Sync', description: 'Discuss the Q1 roadmap', startDate: new Date(Date.now() + 3600_000) }
})
```

</details>

<details> <summary>Payments & Business</summary>

```javascript
await sock.sendMessage(jid, { requestPaymentFrom: recipientJid, text: 'Payment for order #123' })
await sock.sendMessage(jid, { paymentInviteServiceType: 1 })
await sock.sendMessage(jid, { orderText: 'Your order summary', thumbnail: fs.readFileSync('./order-thumb.jpg') })
await sock.sendMessage(jid, { document: { url: './invoice.pdf' }, mimetype: 'application/pdf', invoiceNote: 'Invoice #1024' })

// sponsored ad card on any message
await sock.sendMessage(jid, {
  text: 'Check this deal!',
  externalAdReply: { title: 'Big Sale', body: '50% off', thumbnail: fs.readFileSync('./thumb.jpg'), mediaType: 1, url: 'https://example.com' }
})

await sock.sendMessage(jid, { requestPhoneNumber: true })
await sock.sendMessage(jid, { sharePhoneNumber: true })

await sock.sendMessage(jid, {
  groupInvite: { jid: groupJid, inviteCode: code, inviteExpiration: Date.now() + 3600_000, subject: 'My Group', text: 'Join us!' }
})

// disable forwarding
await sock.sendMessage(jid, { limitSharing: true })
```

</details>

<details> <summary>Status</summary>

```javascript
// jid can be an array to choose who sees the status
await sock.sendMessage([contactJid1, contactJid2], { text: 'Status update text' })
```

</details>

---

## Call

Voice calls on top of the socket. Calls use the built-in media engine, so FFmpeg is not needed. Audio files and audio URLs work, but video does not. One `Voip` handles 1:1 calls, group calls, and call links.

### Install

```javascript
import Voip from '@hiroosy/baileys-lite/voip'
```

Calls ship with `@hiroosy/baileys-lite`, so no extra package is needed.

### Create a Voip

```javascript
const voip = new Voip(sock, {
  voipLogLevel: 'warn',
  tmpDir: './tmp'
})
```

Create one `Voip` per socket once it is open. After a reconnect there is a new socket, so create a new `Voip`.

- `voipLogLevel` is one of `trace`, `debug`, `info`, `warn` (default), or `error`.
- `tmpDir` is the folder for downloaded audio.
- `maxConcurrentCalls` limits how many calls run at once. It is unlimited by default. See Multiple calls.

### Answer calls

```javascript
await voip.listen()

voip.on('call_incoming', async call => {
  console.log('incoming from', call.peerJid, call.callId)
  await voip.acceptCall(call.callId)
})

voip.on('call_ended', call => console.log('ended', call.callId))

await voip.rejectCall(callId)
await voip.hangup(callId)
```

`listen()` registers the call handlers and is safe to call twice. `rejectCall()` declines a call, and `hangup()` ends one.

`voip.incoming()` returns the ringing incoming calls. It is a method, not a getter.

`voip.coordinator` is the raw engine, with methods such as `feedLiveAudio` and `setExternalAudioMode`.

The call events on `voip` are `call_incoming`, `call_state`, `call_ended`, `call_peer_mute`, `call_inbound_audio`, `call_inbound_video`, `call_hand_raise`, `call_reaction`, `call_screen_share`, `call_video_state`, `call_outbound_audio_finished`, `call_error`, `call_reconnecting`, `call_reconnected`, `call_group_state`, `call_waiting_room`, and `call_participant_audio`.

### Place a call

```javascript
const call = await voip.call('628123456789', './song.mp3')
await call.hangup()
```

`call.end()` works the same as `call.hangup()`. Calling `voip.call(jid)` without media only rings. `jid` can be a number or a jid, and non-digits are removed.

### Media and playlists

```javascript
await voip.call(jid, './song.mp3')
await voip.call(jid, 'https://example.com/song.mp3')
await voip.call(jid, { audio: './voice.ogg' })

const list = await voip.call(
  jid,
  ['./intro.mp3', 'https://example.com/outro.mp3'],
  null,
  {
    loop: false,
    autoEndCall: true
  }
)
```

A string is a local file or an audio URL. A URL is downloaded first, up to 50 MB. Audio can be mp3, wav, flac, or opus. Video files are not supported.

Playlist items play in order. `loop` repeats the playlist, and `autoEndCall` hangs up when the playlist ends.

### Controls

```javascript
await call.silent(true)
await call.silent(false)
await call.silent()
console.log(call.isSilenced)

call.mute(true)
call.raiseHand(true)
call.react('👍')
await call.shareScreen(true)
await call.shareScreen(false)
```

`silent()` without an argument toggles silence. `mute()` mutes the microphone only. `react()` returns `false` if the call is not connected yet.

### Events

```javascript
call.on('ringing', () => {})
call.on('connected', () => {})
call.on('ended', reason => {})
call.on('error', err => {})

call.on('item', ({ index, kind, source }) => {})
call.on('playlist_looped', () => {})
call.on('playlist_ended', () => {})
call.on('downgraded', () => {})
call.on('silent', state => {})

call.on('peer_mute', muted => {})
call.on('hand_raise', ({ jid, raised }) => {})
call.on('reaction', reaction => {})
call.on('screen_share', share => {})
call.on('peer_video', change => {})
call.on('inbound_audio', pcm => {})
call.on('inbound_video', frame => {})
call.on('audio_finished', () => {})
call.on('reconnecting', detail => {})
call.on('reconnected', () => {})

call.on('group_state', state => {})
call.on('participants_changed', ({ added, removed }) => {})
call.on('waiting_room', room => {})
call.on('participant_audio', (jid, pcm) => {})
```

`ended` gives a reason, and `connection_closed` when the socket drops. `downgraded` means video dropped to audio. `inbound_audio` gives PCM frames of 960 samples, which is 60 ms at 16 kHz. `inbound_video` gives an H.264 access unit. `audio_finished` means the current audio item reached its end. `reconnecting` means the connection is recovering. `participant_audio` gives audio from one participant.

### Video

Video is not supported by the built-in media engine. Video files are rejected, and no video is sent.

`inbound_video` still reports the H.264 access units the peer sends. `shareScreen()` only sends the peer a screen-share notice. It needs a call with video, and it does not send a picture.

`upgradeToVideo()` resolves to `'accepted'`, `'rejected'`, `'rejected_by_timeout'`, `'error'`, `'timeout'`, or `'cancelled'`.

```javascript
const result = await call.upgradeToVideo()
```

### Group calls

```javascript
const call = await voip.groupCall(
  ['628111111111', '628222222222'],
  './song.mp3',
  '480p',
  { groupJid: '120363000000000000@g.us' }
)

call.on('participants_changed', ({ added, removed }) => {
  console.log('joined:', added.map(p => p.number), 'left:', removed.map(p => p.number))
})
```

The numbers are the people to ring, at least two besides yourself. `groupJid` is the group chat the call belongs to. A group call is one call with several participants, so it uses one slot in `maxConcurrentCalls`.

### Participants and approval

```javascript
call.participants
call.waitingRoom
call.link

await call.addParticipant('628111111111')
await call.ringParticipant('628111111111')
await call.setApprovalRequired(true)
await call.admit('628111111111')
await call.deny('628111111111')
```

`participants` is the current group members. `waitingRoom` lists people waiting for approval, or `null` if none. `link` is the call link, or `null` if the call has none. `addParticipant()` invites into the call, and `ringParticipant()` invites and rings. `setApprovalRequired()` turns the waiting room on or off.

Targets can be a number or a jid. Numbers are converted to a LID before the request is sent.

### Call links and rooms

```javascript
const room = await voip.createRoom('./song.mp3', '480p', {
  requireApproval: true,
  loop: true
})
console.log(room.link)

const joined = await voip.joinLink('https://call.whatsapp.com/voice/xxxx', './song.mp3')

const link = await voip.getLink(room)
const info = await voip.previewLink('https://call.whatsapp.com/voice/xxxx')
```

- `createRoom()` keeps the call open until you hang up. It sets `autoEndCall: false` unless you pass your own.
- `joinLink()` uses a 10 minute safety timeout by default. `safetyMs` changes it. See Multiple calls for what happens when it fires.
- `requireApproval` in `createRoom()` turns the waiting room on once the call is connected.
- `getLink()` takes a room or a call ID. `previewLink()` checks a link before you join it.

### Helpers by call ID

```javascript
voip.activeCalls()
voip.info(callId)
voip.silent(callId, true)
voip.mute(callId, true)
voip.react(callId, '👍')
voip.hand(callId, true)
voip.add(callId, '628111111111')
voip.admit(callId, '628111111111')
voip.deny(callId, '628111111111')
voip.approval(callId, true)
voip.link(callId)
```

`activeCalls()` returns summaries of active calls, and `info()` returns the details of one call, or `null`. The other helpers that take a call ID throw `No active call with id ...` if the call is gone.

### Multiple calls

```javascript
const voip = new Voip(sock, { maxConcurrentCalls: 3 })

const a = await voip.call('628111111111', './song.mp3')
const b = await voip.call('628222222222', './song.mp3')

const results = await voip.callMany(
  ['628111111111', '628222222222', '628333333333'],
  './song.mp3'
)

for (const { jid, call, error } of results) {
  if (error) {
    console.log(jid, 'failed:', error.message)
    continue
  }
  call.on('ended', reason => console.log(jid, 'ended:', reason))
  call.on('error', err => console.error(jid, err))
}

voip.calls
voip.calls[0].callId
voip.calls[0].target
await voip.hangup(callId)
await voip.end()
await voip.end(true)
```

- `maxConcurrentCalls` is unlimited by default. Each call gets its own relay, codec and audio.
- Incoming calls, group calls, call links, and rooms count toward the limit too.
- A call over the limit throws `Maximum concurrent calls reached`. In `callMany()` it is returned as `error` for that number, and the rest still go through.
- `callMany()` takes the same media and options as `call()`, and calls duplicate numbers once.
- `end()` ends all calls. `end(true)` only releases the slots.
- A safety timeout emits `error` if a call never ends. It starts at 105 seconds, or 10 minutes for `joinLink()` and `createRoom()`. When a playlist item starts, audio items clear it. The timeout does not hang up the call, so call `hangup()` yourself when you are done.

### Limits

- Video is not supported. Video files are rejected, and no video is sent.
- Audio the engine cannot decode is rejected. The engine decodes PCM (wav), FLAC, MP3, and Opus, so AAC and Vorbis are rejected.
- One `Voip` per socket. After a reconnect, create a new one.
