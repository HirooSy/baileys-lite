import { randomBytes } from 'node:crypto'
import { URL } from 'node:url'
import { promisify } from 'node:util'
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from 'node:zlib'
import { proto } from '../../proto/index.js'
import { Boom } from '../../core/boom.js'
import { DEFAULT_CONNECTION_CONFIG, DEF_CALLBACK_PREFIX, DEF_TAG_PREFIX, INITIAL_PREKEY_COUNT, MIN_PREKEY_COUNT, NOISE_WA_HEADER, OFFLINE_BATCH_DEBOUNCE_MS, OFFLINE_BATCH_SIZE, PROCESSABLE_HISTORY_TYPES, TimeMs, UPLOAD_TIMEOUT } from '../defaults.js'
import { QueryIds, ReachoutTimelockEnforcementType, DisconnectReason, XWAPaths } from '../constants.js'
import {
	aesEncryptCTR,
	bindWaitForConnectionUpdate,
	buildPairingQRData,
	bytesToCrockford,
	configureSuccessfulPairing,
	Curve,
	derivePairingCodeKey,
	generateLoginNode,
	generateMdTagPrefix,
	generateRegistrationNode,
	getCodeFromWSError,
	getCompanionPlatformId,
	getErrorCodeFromStreamError,
	getNextPreKeysNode,
	isAndroidBrowser,
	makeNoiseHandler,
	promiseTimeout,
	rejectWaVersion,
	resolveWaVersion,
	signedKeyPair,
	xmppSignedPreKey
} from '../utils/wa-protocol-core.js'
import { addTransactionCapability } from '../utils/auth-state-core.js'
import { makeEventBuffer } from '../utils/chat-sync.js'
import { assertNodeErrorFree, binaryNodeToString, encodeBinaryNode, getAllBinaryNodeChildren, getBinaryNodeChild, getBinaryNodeChildren, isLidUser, jidDecode, jidEncode, jidNormalizedUser, S_WHATSAPP_NET } from '../binary/wa-binary.js'
import { BinaryInfo } from '../wam/wam.js'
import { USyncQuery, USyncUser } from './usync.js'
import { normalizeUsername, isValidUsername, isValidUsernameKey } from '../utils/username.js'
import { WebSocketClient } from '../socket-client/websocket-client.js'
import { generateQR } from '../../core/qrcode-terminal.js'
import { retainMemoryGuard } from '../../core/memory.js'

const wMexQuery = (variables, queryId, query, generateMessageTag) =>
	query({
		tag: 'iq',
		attrs: { id: generateMessageTag(), type: 'get', to: S_WHATSAPP_NET, xmlns: 'w:mex' },
		content: [{ tag: 'query', attrs: { query_id: queryId }, content: Buffer.from(JSON.stringify({ variables }), 'utf-8') }]
	})

const WMEX_INFLATERS = [inflateSync, gunzipSync, inflateRawSync, brotliDecompressSync]

const parseJSONSafe = text => {
	try {
		return { value: JSON.parse(text) }
	} catch {
		return null
	}
}

const extractJSON = text => {
	const direct = parseJSONSafe(text)
	if (direct) return direct
	let tried = 0
	for (let i = 0; i < text.length && tried < 16; i++) {
		const open = text[i]
		if (open !== '{' && open !== '[') continue
		tried++
		const end = text.lastIndexOf(open === '{' ? '}' : ']')
		if (end <= i) continue
		const parsed = parseJSONSafe(text.slice(i, end + 1))
		if (parsed) return parsed
	}
	return null
}

const WMEX_NEWSLETTER_SCHEMA = {
	id: 'ID',
	state: { type: 'STATE' },
	thread_metadata: {
		creation_time: 'STR',
		name: { id: 'ID', text: 'STR', update_time: 'STR' },
		picture: { id: 'ID', type: 'PICTURE_TYPE', direct_path: 'STR' },
		preview: { id: 'ID', type: 'PICTURE_TYPE', direct_path: 'STR' },
		description: { id: 'ID', text: 'STR', update_time: 'STR' },
		invite: 'STR',
		handle: 'STR',
		subscribers_count: 'STR',
		verification: 'VERIFICATION',
		settings: { reaction_codes: { value: 'REACTION' } }
	},
	viewer_metadata: { mute: 'MUTE', role: 'ROLE' }
}

const readWMexVarint = (buffer, offset) => {
	let value = 0
	let shift = 0
	for (let i = offset; i < buffer.length && shift < 35; i++) {
		const byte = buffer[i]
		value += (byte & 0x7f) * 2 ** shift
		shift += 7
		if (!(byte & 0x80)) return { value, next: i + 1 }
	}
	return null
}

const decodeWMexBinary = (buffer, dataPath) => {
	if (dataPath !== XWAPaths.xwa2_newsletter_metadata || buffer.length < 3) return undefined
	const blocks = []
	let offset = 1
	while (offset < buffer.length) {
		const header = readWMexVarint(buffer, offset)
		if (!header || header.value % 2 === 1) return undefined
		const end = header.next + header.value / 2
		if (end > buffer.length) return undefined
		blocks.push(buffer.subarray(header.next, end))
		offset = end
	}
	const structure = blocks.pop()
	if (!structure?.length) return undefined
	const tokens = []
	for (let i = 0; i < structure.length; ) {
		const item = readWMexVarint(structure, i)
		if (!item) return undefined
		tokens.push(item.value)
		i = item.next
	}
	const queue = blocks.filter(block => block.length)
	const pools = new Map()
	let cursor = 0
	const readValue = type => {
		const raw = tokens[cursor++]
		if (typeof raw === 'undefined') throw new Error('end of structure')
		if (raw % 2 === 1) return null
		const length = raw / 2
		if (length === 0) return ''
		if (!pools.has(type)) pools.set(type, { block: queue.shift(), offset: 0 })
		const pool = pools.get(type)
		if (!pool.block || pool.offset + length > pool.block.length) throw new Error('pool overflow')
		const text = pool.block.toString('utf-8', pool.offset, pool.offset + length)
		pool.offset += length
		return text
	}
	const readFields = schema => {
		const fields = {}
		for (const [key, spec] of Object.entries(schema)) fields[key] = typeof spec === 'string' ? readValue(spec) : readObject(spec)
		return fields
	}
	const readObject = schema => {
		const marker = tokens[cursor++]
		if (marker % 2 === 1) return null
		if (marker !== 0) throw new Error('invalid object marker')
		return readFields(schema)
	}
	try {
		const value = readFields({ data: { [dataPath]: WMEX_NEWSLETTER_SCHEMA } })
		const drained = queue.length === 0 && [...pools.values()].every(pool => pool.offset === pool.block.length)
		return drained ? value : undefined
	} catch {
		return undefined
	}
}

const decodeWMexContent = (content, dataPath) => {
	const buffer = typeof content === 'string' ? Buffer.from(content, 'utf-8') : Buffer.from(content)
	const direct = extractJSON(buffer.toString('utf-8'))
	if (direct) return { buffer, value: direct.value }
	const binary = decodeWMexBinary(buffer, dataPath)
	if (typeof binary !== 'undefined') return { buffer, value: binary }
	const maxOffset = Math.min(8, buffer.length - 1)
	for (let offset = 0; offset <= maxOffset; offset++) {
		const slice = buffer.subarray(offset)
		for (const inflate of WMEX_INFLATERS) {
			let output
			try {
				output = inflate(slice)
			} catch {
				continue
			}
			const parsed = extractJSON(output.toString('utf-8'))
			if (parsed) return { buffer, value: parsed.value }
		}
	}
	return { buffer, value: undefined }
}

export const executeWMexQuery = async (variables, queryId, dataPath, query, generateMessageTag) => {
	const result = await wMexQuery(variables, queryId, query, generateMessageTag)
	const child = getBinaryNodeChild(result, 'result')
	if (child?.content) {
		const decoded = decodeWMexContent(child.content, dataPath)
		if (typeof decoded.value === 'undefined') {
			throw new Boom(`Unsupported w:mex response encoding (${decoded.buffer.subarray(0, 32).toString('hex')})`, { statusCode: 502, data: { queryId, content: decoded.buffer } })
		}
		const data = decoded.value
		if (data.errors && data.errors.length > 0) {
			const errorMessages = data.errors.map(err => err.message || 'Unknown error').join(', ')
			const firstError = data.errors[0]
			const errorCode = firstError.extensions?.error_code || 400
			throw new Boom(`GraphQL server error: ${errorMessages}`, { statusCode: errorCode, data: firstError })
		}
		const response = dataPath ? data?.data?.[dataPath] : data?.data
		if (typeof response !== 'undefined') return response
	}
	const action = (dataPath || '').startsWith('xwa2_') ? dataPath.substring(5).replace(/_/g, ' ') : dataPath?.replace(/_/g, ' ')
	throw new Boom(`Failed to ${action}, unexpected response structure.`, { statusCode: 400, data: result })
}

const isUnfinishedPairing = creds => creds?.me?.name === '~' && !creds.account

export const makeSocket = config => {
	const { waWebSocketUrl, connectTimeoutMs, logger, keepAliveIntervalMs, browser, auth: authState, printQRInTerminal, defaultQueryTimeoutMs, transactionOpts, qrTimeout, makeSignalRepository } = config
	const publicWAMBuffer = new BinaryInfo()
	const versionPinned = config.version !== DEFAULT_CONNECTION_CONFIG.version
	const versionFetchOptions = config.dispatcher ? { dispatcher: config.dispatcher } : undefined
	let activeConfig = config
	let markHandshakeReady
	let markHandshakeFailed
	const handshakeReady = new Promise((resolve, reject) => {
		markHandshakeReady = resolve
		markHandshakeFailed = reject
	})
	handshakeReady.catch(() => {})
	let serverTimeOffsetMs = 0
	const uqTagId = generateMdTagPrefix()
	const generateMessageTag = () => `${uqTagId}${epoch++}`

	if (browser[1].toLocaleLowerCase().includes('android')) {
		logger.warn('⚠️ Using the Android browser is experimental and may lead to unexpected behavior. Use at your own risk.')
	}

	const syncDisabled = PROCESSABLE_HISTORY_TYPES.map(syncType => config.shouldSyncHistoryMessage({ syncType })).filter(x => x === false).length === PROCESSABLE_HISTORY_TYPES.length
	if (syncDisabled) {
		logger.warn('⚠️ DANGER: DISABLING ALL SYNC BY shouldSyncHistoryMsg PREVENTS BAILEYS FROM ACCESSING INITIAL LID MAPPINGS, LEADING TO INSTABILIY AND SESSION ERRORS')
	}

	const url = new URL(typeof waWebSocketUrl === 'string' ? waWebSocketUrl : waWebSocketUrl.href)
	if (config.mobile || url.protocol === 'tcp:') throw new Boom('Mobile API is not supported anymore', { statusCode: DisconnectReason.loggedOut })
	const routingInfo = authState?.creds?.routingInfo
	let wsConfig = config
	if (routingInfo?.length && !config.disableStickyRouting && (url.protocol === 'wss:' || url.protocol === 'ws:')) {
		if (!url.searchParams.has('ED')) url.searchParams.set('ED', Buffer.from(routingInfo).toString('base64url'))
		const headers = { ...(config.options?.headers || {}) }
		const cookieKey = Object.keys(headers).find(k => k.toLowerCase() === 'cookie')
		const cookie = cookieKey ? headers[cookieKey] : ''
		if (cookieKey) delete headers[cookieKey]
		headers.Cookie = cookie.includes('sticky_routing=') ? cookie : cookie ? `${cookie}; sticky_routing=` : 'sticky_routing='
		wsConfig = { ...config, options: { ...(config.options || {}), headers } }
	}

	const releaseMemoryGuard = retainMemoryGuard(config.memoryTrim)
	const ephemeralKeyPair = Curve.generateKeyPair()

	const noise = makeNoiseHandler({ keyPair: ephemeralKeyPair, NOISE_HEADER: NOISE_WA_HEADER, logger, routingInfo: authState?.creds?.routingInfo, certificateRoot: config.noiseCertificateRoot })

	const ws = new WebSocketClient(url, wsConfig)
	ws.connect()
	const sendPromise = promisify(ws.send)

	const sendRawMessage = async data => {
		if (!ws.isOpen) throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
		const bytes = noise.encodeFrame(data)
		await promiseTimeout(connectTimeoutMs, async (resolve, reject) => {
			try {
				await sendPromise.call(ws, bytes)
				resolve()
			} catch (error) {
				reject(error)
			}
		})
	}

	const sendNode = frame => {
		if (logger.level === 'trace') logger.trace({ xml: binaryNodeToString(frame), msg: 'xml send' })
		const buff = encodeBinaryNode(frame)
		return sendRawMessage(buff)
	}

	const connectionClosedError = () => new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })

	const listenForResponse = (msgId, timeoutMs) => {
		let cleanup = () => {}
		let abort = () => {}
		const promise = promiseTimeout(timeoutMs, (resolve, reject) => {
			const onRecv = data => resolve(data)
			const onClose = () => reject(connectionClosedError())
			const onError = err => reject(err instanceof Error ? err : connectionClosedError())
			ws.on(`${DEF_TAG_PREFIX}${msgId}`, onRecv)
			ws.on('close', onClose)
			ws.on('error', onError)
			abort = reject
			cleanup = () => {
				ws.off(`${DEF_TAG_PREFIX}${msgId}`, onRecv)
				ws.off('close', onClose)
				ws.off('error', onError)
			}
		}).finally(() => cleanup())
		return { promise, abort: error => abort(error) }
	}

	const waitForMessage = async (msgId, timeoutMs = defaultQueryTimeoutMs) => {
		try {
			return await listenForResponse(msgId, timeoutMs).promise
		} catch (error) {
			if (error instanceof Boom && error.output?.statusCode === DisconnectReason.timedOut) return undefined
			throw error
		}
	}

	const query = async (node, timeoutMs) => {
		if (!node.attrs.id) node.attrs.id = generateMessageTag()
		const listener = listenForResponse(node.attrs.id, timeoutMs || defaultQueryTimeoutMs)
		listener.promise.catch(() => {})
		try {
			await sendNode(node)
		} catch (error) {
			listener.abort(error)
			throw error
		}
		const result = await listener.promise
		if (result && 'tag' in result) assertNodeErrorFree(result)
		return result
	}

	const digestKeyBundle = async () => {
		const res = await query({ tag: 'iq', attrs: { to: S_WHATSAPP_NET, type: 'get', xmlns: 'encrypt' }, content: [{ tag: 'digest', attrs: {} }] })
		const digestNode = getBinaryNodeChild(res, 'digest')
		if (!digestNode) {
			await uploadPreKeys(INITIAL_PREKEY_COUNT)
			throw new Error('encrypt/get digest returned no digest node')
		}
	}

	const rotateSignedPreKey = async () => {
		const newId = (creds.signedPreKey.keyId || 0) + 1
		const skey = await signedKeyPair(creds.signedIdentityKey, newId)
		await query({ tag: 'iq', attrs: { to: S_WHATSAPP_NET, type: 'set', xmlns: 'encrypt' }, content: [{ tag: 'rotate', attrs: {}, content: [xmppSignedPreKey(skey)] }] })
		ev.emit('creds.update', { signedPreKey: skey })
	}

	const executeUSyncQuery = async usyncQuery => {
		if (usyncQuery.protocols.length === 0) throw new Boom('USyncQuery must have at least one protocol')

		const validUsers = usyncQuery.users
		const userNodes = validUsers.map(user => ({
			tag: 'user',
			attrs: { jid: !user.phone ? user.id : undefined },
			content: usyncQuery.protocols.map(a => a.getUserElement(user)).filter(a => a !== null)
		}))
		const listNode = { tag: 'list', attrs: {}, content: userNodes }
		const queryNode = { tag: 'query', attrs: {}, content: usyncQuery.protocols.map(a => a.getQueryElement()) }
		const iq = {
			tag: 'iq',
			attrs: { to: S_WHATSAPP_NET, type: 'get', xmlns: 'usync' },
			content: [{ tag: 'usync', attrs: { context: usyncQuery.context, mode: usyncQuery.mode, sid: generateMessageTag(), last: 'true', index: '0' }, content: [queryNode, listNode] }]
		}
		const result = await query(iq)
		return usyncQuery.parseUSyncQueryResult(result)
	}

	const onWhatsApp = async (...phoneNumber) => {
		let usyncQuery = new USyncQuery()
		let contactEnabled = false
		for (const jid of phoneNumber) {
			if (isLidUser(jid)) {
				logger?.warn('LIDs are not supported with onWhatsApp')
				continue
			}
			if (!contactEnabled) {
				contactEnabled = true
				usyncQuery = usyncQuery.withContactProtocol()
			}
			const phone = `+${jid.replace('+', '').split('@')[0]?.split(':')[0]}`
			usyncQuery.withUser(new USyncUser().withPhone(phone))
		}
		if (usyncQuery.users.length === 0) return []
		const results = await executeUSyncQuery(usyncQuery)
		if (results) return results.list.filter(a => !!a.contact).map(({ contact, id }) => ({ jid: id, exists: contact }))
	}

	const pnFromLIDUSync = async jids => {
		const usyncQuery = new USyncQuery().withLIDProtocol().withContext('background')
		for (const jid of jids) {
			if (isLidUser(jid)) {
				logger?.warn('LID user found in LID fetch call')
				continue
			}
			usyncQuery.withUser(new USyncUser().withId(jid))
		}
		if (usyncQuery.users.length === 0) return []
		const results = await executeUSyncQuery(usyncQuery)
		return results ? results.list.filter(a => !!a.lid).map(({ lid, id }) => ({ pn: id, lid })) : []
	}

	const resolveUsername = async (handle, usernameKey) => {
		const username = normalizeUsername(handle)
		if (!isValidUsername(username)) throw new Boom('Invalid username', { statusCode: 400 })
		if (usernameKey !== undefined && !isValidUsernameKey(usernameKey)) {
			throw new Boom('Invalid username key: expected a 4-digit string', { statusCode: 400 })
		}

		const usyncUser = new USyncUser().withUsername(username)
		if (usernameKey) usyncUser.withUsernameKey(usernameKey)

		const usyncQuery = new USyncQuery().withContactProtocol().withUser(usyncUser)
		const userNode = {
			tag: 'user',
			attrs: {},
			content: [usyncQuery.protocols[0].getUserElement(usyncUser)].filter(a => a !== null)
		}
		const iq = {
			tag: 'iq',
			attrs: { to: S_WHATSAPP_NET, type: 'get', xmlns: 'usync' },
			content: [
				{
					tag: 'usync',
					attrs: { context: usyncQuery.context, mode: usyncQuery.mode, sid: generateMessageTag(), last: 'true', index: '0' },
					content: [
						{ tag: 'query', attrs: {}, content: [{ tag: 'contact', attrs: {} }] },
						{ tag: 'list', attrs: {}, content: [userNode] }
					]
				}
			]
		}

		const result = await query(iq)
		const usyncNode = getBinaryNodeChild(result, 'usync')
		const listNode = usyncNode ? getBinaryNodeChild(usyncNode, 'list') : undefined
		const resultUserNode = listNode ? getBinaryNodeChild(listNode, 'user') : undefined
		if (!resultUserNode) return { status: 'not-found' }

		const contactNode = getBinaryNodeChild(resultUserNode, 'contact')
		if (!contactNode) return { status: 'not-found' }

		const errorNode = getBinaryNodeChild(contactNode, 'error')
		if (errorNode) {

			return { status: 'key-required' }
		}

		if (contactNode.attrs?.type !== 'in') return { status: 'not-found' }

		const jid = resultUserNode.attrs?.jid
		if (!jid) return { status: 'key-required' }

		return { status: 'ok', jid: jidNormalizedUser(jid) }
	}

	const ev = makeEventBuffer(logger)
	const { creds } = authState

	if (isUnfinishedPairing(creds)) {
		logger.info({ me: creds.me?.id }, 'discarding unfinished pairing state from a previous attempt')
		creds.me = undefined
		creds.registered = false
	}

	const keys = addTransactionCapability(authState.keys, logger, transactionOpts)
	const signalRepository = makeSignalRepository({ creds, keys }, logger, pnFromLIDUSync)
	let lastDateRecv
	let epoch = 1
	let keepAliveReq
	let qrTimer
	let refreshPairingQR
	let closed = false
	let offlineCatchUpActive = false
	let offlineStanzasSinceRequest = 0
	let offlineBatchTimer
	const socketEndHandlers = []

	const onUnexpectedError = (err, msg) => {
		logger.error({ err }, `unexpected error in '${msg}'`)
	}

	const awaitNextMessage = async sendMsg => {
		if (!ws.isOpen) throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
		let onOpen
		let onClose
		let onError
		const result = promiseTimeout(connectTimeoutMs, (resolve, reject) => {
			onOpen = resolve
			onClose = () => reject(connectionClosedError())
			onError = mapWebSocketError(reject)
			ws.on('frame', onOpen)
			ws.on('close', onClose)
			ws.on('error', onError)
		}).finally(() => {
			ws.off('frame', onOpen)
			ws.off('close', onClose)
			ws.off('error', onError)
		})
		if (sendMsg) sendRawMessage(sendMsg).catch(error => onError(error))
		return result
	}

	const prepareClientVersion = async () => {
		if (config.autoUpdateVersion === false) return
		const version = await resolveWaVersion(config.version, { pinned: versionPinned, floor: DEFAULT_CONNECTION_CONFIG.version, fetchOptions: versionFetchOptions })
		if (version.join('.') !== config.version.join('.')) {
			logger.info({ from: config.version.join('.'), to: version.join('.') }, 'using refreshed WhatsApp Web version')
			activeConfig = { ...config, version }
		}
	}

	const validateConnection = async () => {
		let helloMsg = { clientHello: { ephemeral: ephemeralKeyPair.public } }
		helloMsg = proto.HandshakeMessage.fromObject(helloMsg)
		logger.info({ browser, helloMsg }, 'connected to WA')
		const init = proto.HandshakeMessage.encode(helloMsg).finish()
		const result = await awaitNextMessage(init)
		const handshake = proto.HandshakeMessage.decode(result)
		logger.trace({ handshake }, 'handshake recv from WA')
		const keyEnc = noise.processHandshake(handshake, creds.noiseKey)
		let node
		if (!creds.me) {
			node = generateRegistrationNode(creds, activeConfig, isAndroidBrowser(activeConfig.browser))
			logger.info({ node }, 'not logged in, attempting registration...')
		} else {
			node = generateLoginNode(creds.me.id, activeConfig, isAndroidBrowser(activeConfig.browser))
			logger.info({ node }, 'logging in...')
		}
		const payloadEnc = noise.encrypt(proto.ClientPayload.encode(node).finish())
		await sendRawMessage(proto.HandshakeMessage.encode({ clientFinish: { static: keyEnc, payload: payloadEnc } }).finish())
		await noise.finishInit()
		startKeepAliveRequest()
		markHandshakeReady()
	}

	const getAvailablePreKeysOnServer = async () => {
		const result = await query({ tag: 'iq', attrs: { id: generateMessageTag(), xmlns: 'encrypt', type: 'get', to: S_WHATSAPP_NET }, content: [{ tag: 'count', attrs: {} }] })
		const countChild = getBinaryNodeChild(result, 'count')
		return +countChild.attrs.value
	}

	let uploadPreKeysPromise = null

	const uploadPreKeys = async (count = INITIAL_PREKEY_COUNT) => {
		if (uploadPreKeysPromise) {
			logger.debug('Pre-key upload already in progress, waiting for completion')
			await uploadPreKeysPromise
			return
		}
		let pendingNode
		let pendingCommit
		const uploadLogic = async retryCount => {
			logger.info({ count, retryCount }, 'uploading pre-keys')
			if (!pendingNode) {
				const generated = await keys.transaction(async () => {
					logger.debug({ requestedCount: count }, 'generating pre-keys with requested count')
					const { allocUpdate, commitUpdate, node } = await getNextPreKeysNode({ creds, keys }, count)
					ev.emit('creds.update', allocUpdate)
					return { node, commitUpdate }
				}, creds?.me?.id || 'upload-pre-keys')
				pendingNode = generated.node
				pendingCommit = generated.commitUpdate
			}
			if (!ws.isOpen) throw new Boom('socket closed mid-upload, deferring to reconnect', { statusCode: DisconnectReason.connectionClosed })
			try {
				await query(pendingNode)
				logger.info({ count }, 'uploaded pre-keys successfully')
				if (pendingCommit) ev.emit('creds.update', pendingCommit)
			} catch (uploadError) {
				logger.error({ uploadError: uploadError.toString(), count }, 'Failed to upload pre-keys to server')
				if (retryCount < 3) {
					const backoffDelay = Math.min(1000 * Math.pow(2, retryCount), 10000)
					logger.info(`Retrying pre-key upload in ${backoffDelay}ms`)
					await new Promise(resolve => setTimeout(resolve, backoffDelay))
					return uploadLogic(retryCount + 1)
				}
				throw uploadError
			}
		}
		let uploadTimer
		const uploadTimeout = new Promise((_, reject) => {
			uploadTimer = setTimeout(() => reject(new Boom('Pre-key upload timeout', { statusCode: 408 })), UPLOAD_TIMEOUT)
		})
		uploadPreKeysPromise = Promise.race([uploadLogic(0), uploadTimeout])
		try {
			await uploadPreKeysPromise
		} finally {
			clearTimeout(uploadTimer)
			uploadPreKeysPromise = null
		}
	}

	const verifyCurrentPreKeyExists = async () => {
		const currentPreKeyId = creds.nextPreKeyId - 1
		if (currentPreKeyId <= 0) return { exists: false, currentPreKeyId: 0 }
		const preKeys = await keys.get('pre-key', [currentPreKeyId.toString()])
		return { exists: !!preKeys[currentPreKeyId.toString()], currentPreKeyId }
	}

	const uploadPreKeysToServerIfRequired = async () => {
		try {
			const preKeyCount = await getAvailablePreKeysOnServer()
			const { exists: currentPreKeyExists, currentPreKeyId } = await verifyCurrentPreKeyExists()
			logger.info(`${preKeyCount} pre-keys found on server`)
			logger.info(`Current prekey ID: ${currentPreKeyId}, exists in storage: ${currentPreKeyExists}`)
			const lowServerCount = preKeyCount <= MIN_PREKEY_COUNT
			const missingCurrentPreKey = !currentPreKeyExists && currentPreKeyId > 0
			if (lowServerCount || missingCurrentPreKey) {
				const reasons = []
				if (lowServerCount) reasons.push(`server count low (${preKeyCount})`)
				if (missingCurrentPreKey) reasons.push(`current prekey ${currentPreKeyId} missing from storage`)
				logger.info(`Uploading PreKeys due to: ${reasons.join(', ')}`)
				await uploadPreKeys(INITIAL_PREKEY_COUNT)
			} else {
				logger.info(`PreKey validation passed - Server: ${preKeyCount}, Current prekey ${currentPreKeyId} exists`)
			}
		} catch (error) {
			logger.error({ error }, 'Failed to check/upload pre-keys during initialization')
		}
	}

	const onMessageReceived = async data => {
		try {
			await noise.decodeFrame(data, frame => {
				lastDateRecv = new Date()
				if (!(frame instanceof Uint8Array)) noteOfflineStanza(frame)
				let anyTriggered = false
				anyTriggered = ws.emit('frame', frame)
				if (!(frame instanceof Uint8Array)) {
					const msgId = frame.attrs.id
					if (logger.level === 'trace') logger.trace({ xml: binaryNodeToString(frame), msg: 'recv xml' })
					anyTriggered = ws.emit(`${DEF_TAG_PREFIX}${msgId}`, frame) || anyTriggered
					const l0 = frame.tag
					const l1 = frame.attrs || {}
					const l2 = Array.isArray(frame.content) ? frame.content[0]?.tag : ''
					for (const key of Object.keys(l1)) {
						anyTriggered = ws.emit(`${DEF_CALLBACK_PREFIX}${l0},${key}:${l1[key]},${l2}`, frame) || anyTriggered
						anyTriggered = ws.emit(`${DEF_CALLBACK_PREFIX}${l0},${key}:${l1[key]}`, frame) || anyTriggered
						anyTriggered = ws.emit(`${DEF_CALLBACK_PREFIX}${l0},${key}`, frame) || anyTriggered
					}
					anyTriggered = ws.emit(`${DEF_CALLBACK_PREFIX}${l0},,${l2}`, frame) || anyTriggered
					anyTriggered = ws.emit(`${DEF_CALLBACK_PREFIX}${l0}`, frame) || anyTriggered
					if (!anyTriggered && logger.level === 'debug') logger.debug({ unhandled: true, msgId, fromMe: false, frame }, 'communication recv')
				}
			})
		} catch (err) {
			if (closed) return
			logger.error({ err }, 'failed to process inbound frame, closing connection')
			void end(new Boom('Connection Terminated (inbound frame failed)', { statusCode: DisconnectReason.connectionLost, data: { cause: err } }))
		}
	}

	const end = async error => {
		if (closed) {
			logger.trace({ trace: error?.stack }, 'connection already closed')
			return
		}
		closed = true
		markHandshakeFailed(error || new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed }))
		logger.info({ trace: error?.stack }, error ? 'connection errored' : 'connection closed')
		clearInterval(keepAliveReq)
		clearTimeout(qrTimer)
		refreshPairingQR = undefined
		stopOfflineCatchUp()

		consecutivePingFailures = 0

		ws.removeAllListeners()
		ws.on('error', () => {})

		noise.destroy?.()
		signalRepository.close?.()
		releaseMemoryGuard()
		if (!ws.isClosed && !ws.isClosing) {
			try {

				await Promise.race([ws.close(), new Promise(resolve => setTimeout(resolve, 5000))])
			} catch {

			}
		}
		for (const handler of socketEndHandlers) {
			try {
				await handler(error)
			} catch (err) {
				logger.error({ err }, 'error in socket end handler')
			}
		}
		if (didStartBuffer && ev.isBuffering()) ev.flush()
		didStartBuffer = false
		ev.emit('connection.update', { connection: 'close', lastDisconnect: { error, date: new Date() } })
		ev.removeAllListeners('connection.update')
		ev.destroy()
	}

	const waitForSocketOpen = async () => {
		if (ws.isOpen) return
		if (ws.isClosed || ws.isClosing) throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
		let onOpen
		let onClose
		let onError
		await new Promise((resolve, reject) => {
			onOpen = () => resolve(undefined)
			onClose = () => reject(connectionClosedError())
			onError = mapWebSocketError(reject)
			ws.on('open', onOpen)
			ws.on('close', onClose)
			ws.on('error', onError)
		}).finally(() => {
			ws.off('open', onOpen)
			ws.off('close', onClose)
			ws.off('error', onError)
		})
	}

	let keepAliveInFlight = false

	let consecutivePingFailures = 0
	const MAX_PING_FAILURES = 3
	const runKeepAliveCheck = () => {
		if (closed) return
		if (!lastDateRecv) lastDateRecv = new Date()
		const diff = Date.now() - lastDateRecv.getTime()

		if (diff > keepAliveIntervalMs * 2 + 5000) {
			logger.warn({ diff, keepAliveIntervalMs }, 'connection silent for too long')
			void end(new Boom('Connection was lost', { statusCode: DisconnectReason.connectionLost }))
			return
		}
		if (!ws.isOpen) {
			logger.warn('keep alive called when WS not open')
			return
		}
		if (keepAliveInFlight) {
			logger.trace('keep alive skipped: ping already in flight')
			return
		}

		if (diff < keepAliveIntervalMs / 2) {
			logger.trace('keep alive skipped: recent inbound activity', { diff })
			return
		}
		keepAliveInFlight = true
		query({ tag: 'iq', attrs: { id: generateMessageTag(), to: S_WHATSAPP_NET, type: 'get', xmlns: 'w:p' }, content: [{ tag: 'ping', attrs: {} }] }, keepAliveIntervalMs)
			.then(() => {

				consecutivePingFailures = 0
			})
			.catch(err => {
				consecutivePingFailures++
				logger.warn({ trace: err.stack, consecutivePingFailures, maxFailures: MAX_PING_FAILURES }, 'keep alive ping failed')
				if (consecutivePingFailures >= MAX_PING_FAILURES) {
					logger.warn('max ping failures reached, closing connection')
					void end(new Boom('Connection was lost (ping failures)', { statusCode: DisconnectReason.connectionLost, data: { cause: err } }))
				}
			})
			.finally(() => {
				keepAliveInFlight = false
			})
	}

	const KEEPALIVE_STALL_TOLERANCE_MS = 1000
	let lastKeepAliveTick = 0
	const startKeepAliveRequest = () => {
		lastKeepAliveTick = Date.now()
		keepAliveReq = setInterval(() => {
			const now = Date.now()
			const stalledMs = Math.max(0, now - lastKeepAliveTick - keepAliveIntervalMs)
			lastKeepAliveTick = now
			if (!lastDateRecv) lastDateRecv = new Date()
			if (stalledMs > KEEPALIVE_STALL_TOLERANCE_MS) {
				lastDateRecv = new Date(Math.min(now, lastDateRecv.getTime() + stalledMs))
				logger.warn({ stalledMs, keepAliveIntervalMs }, 'event loop was blocked, keep-alive silence window shifted')
			}
			setImmediate(runKeepAliveCheck)
		}, keepAliveIntervalMs)
	}

	const sendPassiveIq = tag => query({ tag: 'iq', attrs: { to: S_WHATSAPP_NET, xmlns: 'passive', type: 'set' }, content: [{ tag, attrs: {} }] })

	const logout = async msg => {
		const jid = authState.creds.me?.id
		if (jid) {
			await sendNode({
				tag: 'iq',
				attrs: { to: S_WHATSAPP_NET, type: 'set', id: generateMessageTag(), xmlns: 'md' },
				content: [{ tag: 'remove-companion-device', attrs: { jid, reason: 'user_initiated' } }]
			})
		}
		void end(new Boom(msg || 'Intentional Logout', { statusCode: DisconnectReason.loggedOut }))
	}

	const requestPairingCode = async (phoneNumber, customPairingCode) => {
		const customCode = customPairingCode == null ? '' : String(customPairingCode)
		if (customCode && customCode.length !== 8) throw new Error('Custom pairing code must be exactly 8 characters')
		const phone = String(phoneNumber ?? '').replace(/\D/g, '')
		if (phone.length < 7 || phone.length > 15) throw new Error('Invalid phone number: use the international format, digits only (e.g. 6281234567890)')
		if (authState.creds.account) throw new Boom('Session is already paired, log out before requesting a new pairing code', { statusCode: 400 })
		if (closed) throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
		await waitForSocketOpen()
		await handshakeReady
		if (closed || !ws.isOpen) throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })

		const previous = { me: authState.creds.me, pairingCode: authState.creds.pairingCode }
		const pairingCode = customCode || bytesToCrockford(randomBytes(5))
		const me = { id: jidEncode(phone, 's.whatsapp.net'), name: '~' }
		authState.creds.pairingCode = pairingCode
		authState.creds.me = me
		ev.emit('creds.update', authState.creds)
		try {
			await query({
				tag: 'iq',
				attrs: { to: S_WHATSAPP_NET, type: 'set', id: generateMessageTag(), xmlns: 'md' },
				content: [
					{
						tag: 'link_code_companion_reg',
						attrs: { jid: authState.creds.me.id, stage: 'companion_hello', should_show_push_notification: 'true' },
						content: [
							{ tag: 'link_code_pairing_wrapped_companion_ephemeral_pub', attrs: {}, content: await generatePairingKey() },
							{ tag: 'companion_server_auth_key_pub', attrs: {}, content: authState.creds.noiseKey.public },
							{ tag: 'companion_platform_id', attrs: {}, content: getCompanionPlatformId(browser) },
							{ tag: 'companion_platform_display', attrs: {}, content: isAndroidBrowser(browser) ? `Chrome (${browser[1]})` : `${browser[1]} (${browser[0]})` },
							{ tag: 'link_code_pairing_nonce', attrs: {}, content: '0' }
						]
					}
				]
			})
		} catch (error) {
			if (authState.creds.pairingCode === pairingCode && authState.creds.me === me) {
				authState.creds.me = previous.me
				authState.creds.pairingCode = previous.pairingCode
				ev.emit('creds.update', authState.creds)
			}
			throw error
		}
		return authState.creds.pairingCode
	}

	async function generatePairingKey() {
		const salt = randomBytes(32)
		const randomIv = randomBytes(16)
		const key = await derivePairingCodeKey(authState.creds.pairingCode, salt)
		const ciphered = aesEncryptCTR(authState.creds.pairingEphemeralKeyPair.public, key, randomIv)
		return Buffer.concat([salt, randomIv, ciphered])
	}

	const sendWAMBuffer = wamBuffer =>
		query({
			tag: 'iq',
			attrs: { to: S_WHATSAPP_NET, id: generateMessageTag(), xmlns: 'w:stats' },
			content: [{ tag: 'add', attrs: { t: Math.round(Date.now() / 1000) + '' }, content: wamBuffer }]
		})

	ws.on('message', onMessageReceived)
	ws.on('open', async () => {
		try {
			await prepareClientVersion()
			if (closed) return
			await validateConnection()
		} catch (err) {
			logger.error({ err }, 'error in validating connection')
			markHandshakeFailed(err)
			void end(err)
		}
	})
	ws.on('error', mapWebSocketError(end))
	ws.on('close', (code, reason) => {
		const wsReason = reason ? String(reason) : ''
		logger.info({ wsCode: code, wsReason }, 'websocket closed')
		void end(new Boom('Connection Terminated', { statusCode: DisconnectReason.connectionClosed, data: { wsCode: code, wsReason } }))
	})

	ws.on('CB:xmlstreamend', () => void end(new Boom('Connection Terminated by Server', { statusCode: DisconnectReason.connectionClosed })))

	ws.on('CB:iq,type:set,pair-device', async stanza => {
		const iq = { tag: 'iq', attrs: { to: S_WHATSAPP_NET, type: 'result', id: stanza.attrs.id } }
		await sendNode(iq)
		const pairDeviceNode = getBinaryNodeChild(stanza, 'pair-device')
		const refNodes = getBinaryNodeChildren(pairDeviceNode, 'ref')
		const noiseKeyB64 = Buffer.from(creds.noiseKey.public).toString('base64')
		const identityKeyB64 = Buffer.from(creds.signedIdentityKey.public).toString('base64')
		let currentRef
		const renderQR = ref => {
			const qr = buildPairingQRData(ref, noiseKeyB64, identityKeyB64, creds.advSecretKey, browser)
			ev.emit('connection.update', { qr })
			if (printQRInTerminal) generateQR(qr, { small: true }, output => console.log('\n' + output))
		}
		refreshPairingQR = () => {
			if (currentRef && ws.isOpen) renderQR(currentRef)
		}
		let qrMs = qrTimeout || 60000
		const genPairQR = () => {
			if (!ws.isOpen) return
			const refNode = refNodes.shift()
			if (!refNode) {
				void end(new Boom('QR refs attempts ended', { statusCode: DisconnectReason.timedOut }))
				return
			}
			currentRef = refNode.content.toString('utf-8')
			renderQR(currentRef)
			qrTimer = setTimeout(genPairQR, qrMs)
			qrMs = qrTimeout || 20000
		}
		genPairQR()
	})

	ws.on('CB:notification,type:companion_reg_refresh', node => {
		if (!getBinaryNodeChild(node, 'companion_reg_refresh') && !getBinaryNodeChild(node, 'pair-device-rotate-qr')) return
		if (creds.me) return
		creds.advSecretKey = randomBytes(32).toString('base64')
		ev.emit('creds.update', { advSecretKey: creds.advSecretKey })
		refreshPairingQR?.()
	})

	ws.on('CB:iq,,pair-success', async stanza => {
		logger.debug('pair success recv')
		try {
			updateServerTimeOffset(stanza)
			const { reply, creds: updatedCreds } = configureSuccessfulPairing(stanza, creds)
			logger.info({ me: updatedCreds.me, platform: updatedCreds.platform }, 'pairing configured successfully, expect to restart the connection...')
			ev.emit('creds.update', updatedCreds)
			ev.emit('connection.update', { isNewLogin: true, qr: undefined })
			await sendNode(reply)
			void sendUnifiedSession()
		} catch (error) {
			logger.info({ trace: error.stack }, 'error in pairing')
			void end(error)
		}
	})

	ws.on('CB:success', async node => {
		try {
			updateServerTimeOffset(node)
			await uploadPreKeysToServerIfRequired()
			await sendPassiveIq('active')
			try {
				await digestKeyBundle()
			} catch (e) {
				logger.warn({ e }, 'failed to run digest after login')
			}
		} catch (err) {
			logger.warn({ err }, 'failed to send initial passive iq')
		}
		logger.info('opened connection to WA')
		clearTimeout(qrTimer)
		ev.emit('creds.update', { me: { ...authState.creds.me, lid: node.attrs.lid } })
		ev.emit('connection.update', { connection: 'open' })
		void sendUnifiedSession()
		if (node.attrs.lid && authState.creds.me?.id) {
			const myLID = node.attrs.lid
			process.nextTick(async () => {
				try {
					const myPN = authState.creds.me.id
					await signalRepository.lidMapping.storeLIDPNMappings([{ lid: myLID, pn: myPN }])
					const { user, device } = jidDecode(myPN)
					await authState.keys.set({ 'device-list': { [user]: [device?.toString() || '0'] } })
					await signalRepository.migrateSession(myPN, myLID)
					logger.info({ myPN, myLID }, 'Own LID session created successfully')
				} catch (error) {
					logger.error({ error, lid: myLID }, 'Failed to create own LID session')
				}
			})
		}
	})
	ws.on('CB:stream:error', node => {
		const [reasonNode] = getAllBinaryNodeChildren(node)
		logger.error({ reasonNode, fullErrorNode: node }, 'stream errored out')
		const { reason, statusCode } = getErrorCodeFromStreamError(node)
		void end(new Boom(`Stream Errored (${reason})`, { statusCode, data: reasonNode || node }))
	})

	ws.on('CB:failure', node => {
		const reason = +(node.attrs.reason || 500)
		if (reason === 405) {
			logger.warn({ version: activeConfig.version.join('.') }, 'client version rejected by server, refreshing it for the next connection')
			rejectWaVersion(activeConfig.version, versionFetchOptions)
		}
		void end(new Boom('Connection Failure', { statusCode: reason, data: node.attrs }))
	})
	ws.on('CB:ib,,downgrade_webclient', () => {
		void end(new Boom('Multi-device beta not joined', { statusCode: DisconnectReason.multideviceMismatch }))
	})
	const requestOfflineBatch = async () => {
		offlineStanzasSinceRequest = 0
		try {
			await sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: OFFLINE_BATCH_SIZE.toString() } }] })
		} catch {
			if (offlineCatchUpActive && !closed && ws.isOpen) {
				clearTimeout(offlineBatchTimer)
				offlineBatchTimer = setTimeout(() => {
					offlineBatchTimer = undefined
					if (offlineCatchUpActive && !closed) void requestOfflineBatch()
				}, OFFLINE_BATCH_DEBOUNCE_MS)
			}
		}
	}
	const stopOfflineCatchUp = () => {
		offlineCatchUpActive = false
		offlineStanzasSinceRequest = 0
		clearTimeout(offlineBatchTimer)
		offlineBatchTimer = undefined
	}
	const noteOfflineStanza = frame => {
		if (!offlineCatchUpActive || frame.attrs?.offline === undefined) return
		offlineStanzasSinceRequest += 1
		clearTimeout(offlineBatchTimer)
		offlineBatchTimer = setTimeout(() => {
			offlineBatchTimer = undefined
			if (closed || !offlineCatchUpActive || !offlineStanzasSinceRequest) return
			void requestOfflineBatch()
		}, OFFLINE_BATCH_DEBOUNCE_MS)
	}
	ws.on('CB:ib,,offline_preview', async node => {
		logger.info('offline preview received', JSON.stringify(node))
		stopOfflineCatchUp()
		offlineCatchUpActive = true
		await requestOfflineBatch()
	})
	ws.on('CB:ib,,edge_routing', node => {
		const edgeRoutingNode = getBinaryNodeChild(node, 'edge_routing')
		const routingInfo = getBinaryNodeChild(edgeRoutingNode, 'routing_info')
		if (routingInfo?.content) {
			authState.creds.routingInfo = Buffer.from(routingInfo?.content)
			ev.emit('creds.update', authState.creds)
		}
	})

	let didStartBuffer = false
	process.nextTick(() => {
		if (creds.me?.id) {
			ev.buffer()
			didStartBuffer = true
		}
		ev.emit('connection.update', { connection: 'connecting', receivedPendingNotifications: false, qr: undefined })
	})

	ws.on('CB:ib,,offline', node => {
		stopOfflineCatchUp()
		const child = getBinaryNodeChild(node, 'offline')
		const offlineNotifs = +(child?.attrs.count || 0)
		logger.info(`handled ${offlineNotifs} offline messages/notifications`)
		if (didStartBuffer) {
			ev.flush()
			logger.trace('flushed events for initial buffer')
		}
		ev.emit('connection.update', { receivedPendingNotifications: true })
	})

	ev.on('creds.update', update => {
		const name = update.me?.name
		if (name && name !== '~' && creds.me?.name !== name) {
			logger.debug({ name }, 'updated pushName')
			sendNode({ tag: 'presence', attrs: { name } }).catch(err => logger.warn({ trace: err.stack }, 'error in sending presence update on name change'))
		}
		Object.assign(creds, update)
	})

	const updateServerTimeOffset = ({ attrs }) => {
		const tValue = attrs?.t
		if (!tValue) return
		const parsed = Number(tValue)
		if (Number.isNaN(parsed) || parsed <= 0) return
		const localMs = Date.now()
		serverTimeOffsetMs = parsed * 1000 - localMs
		logger.debug({ offset: serverTimeOffsetMs }, 'calculated server time offset')
	}
	const getUnifiedSessionId = () => {
		const offsetMs = 3 * TimeMs.Day
		const now = Date.now() + serverTimeOffsetMs
		return ((now + offsetMs) % TimeMs.Week).toString()
	}
	const sendUnifiedSession = async () => {
		if (!ws.isOpen) return
		const node = { tag: 'ib', attrs: {}, content: [{ tag: 'unified_session', attrs: { id: getUnifiedSessionId() } }] }
		try {
			await sendNode(node)
		} catch (error) {
			logger.debug({ error }, 'failed to send unified_session telemetry')
		}
	}

	const registerSocketEndHandler = handler => {
		socketEndHandlers.push(handler)
	}

	const fetchAccountReachoutTimelock = async () => {
		const queryResult = await executeWMexQuery({}, QueryIds.REACHOUT_TIMELOCK, XWAPaths.xwa2_fetch_account_reachout_timelock, query, generateMessageTag)
		const result = {
			isActive: !!queryResult?.is_active,
			timeEnforcementEnds: queryResult?.time_enforcement_ends && queryResult?.time_enforcement_ends !== '0' ? new Date(parseInt(queryResult.time_enforcement_ends, 10) * 1000) : undefined,
			enforcementType: queryResult?.enforcement_type ?? ReachoutTimelockEnforcementType.DEFAULT
		}
		ev.emit('connection.update', { reachoutTimeLock: result })
		return result
	}

	const fetchNewChatMessageCap = async () => executeWMexQuery({ input: { type: 'INDIVIDUAL_NEW_CHAT_MSG' } }, QueryIds.MESSAGE_CAPPING_INFO, XWAPaths.xwa2_message_capping_info, query, generateMessageTag)

	return {
		type: 'md',
		ws,
		ev,
		authState: { creds, keys },
		signalRepository,
		get user() {
			return authState.creds.me
		},

		get connectionHealth() {
			return {
				lastMessageReceived: lastDateRecv,
				consecutivePingFailures
			}
		},
		generateMessageTag,
		query,
		waitForMessage,
		waitForSocketOpen,
		sendRawMessage,
		sendNode,
		logout,
		end,
		registerSocketEndHandler,
		onUnexpectedError,
		uploadPreKeys,
		uploadPreKeysToServerIfRequired,
		digestKeyBundle,
		rotateSignedPreKey,
		requestPairingCode,
		updateServerTimeOffset,
		sendUnifiedSession,
		wamBuffer: publicWAMBuffer,

		waitForConnectionUpdate: bindWaitForConnectionUpdate(ev),
		sendWAMBuffer,
		executeUSyncQuery,
		onWhatsApp,
		resolveUsername,
		fetchAccountReachoutTimelock,
		fetchNewChatMessageCap
	}
}

function mapWebSocketError(handler) {
	return error => {
		handler(new Boom(`WebSocket Error (${error?.message})`, { statusCode: getCodeFromWSError(error), data: error }))
	}
}
