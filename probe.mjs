#!/usr/bin/env node
/**
 * wa-blast-probe — probe Baileys mandiri untuk masalah pengiriman WA Blast.
 *
 * Yang dilakukan (sesuai permintaan Wisanggeni: sesi + sendMessage):
 *   1. Membuat sesi WhatsApp melalui kode pairing (nomor baru).
 *   2. Untuk SATU nomor tujuan, memeriksa dan mencatat:
 *      - onWhatsApp: apakah nomor terdaftar di WhatsApp?
 *      - Pemetaan LID: apakah PN dapat dipetakan ke LID? (getLIDForPN)
 *      - tc-token: apakah token privasi untuk penerima ini sudah tersimpan?
 *   3. Mengirim SATU pesan tes dan mencatat hasilnya:
 *      - hasil sendMessage (ID pesan atau error) beserta receipt yang diterima; atau
 *      - error persisnya (479 smax-invalid / 403 / 503 / lainnya) beserta detail.
 *
 * Mode:
 *   --mode baseline : perilaku standar Baileys 7.x.
 *                     CATATAN: Baileys standar baru menerbitkan tc-token SETELAH
 *                     pengiriman pertama. Jadi, pesan pertama ke non-kontak dikirim
 *                     TANPA tc-token — inilah dugaan penyebab utamanya.
 *   --mode patched  : menerbitkan token privasi untuk penerima SEBELUM pengiriman
 *                     (sock.issuePrivacyTokens), lalu menyimpannya agar pesan pertama
 *                     sudah membawa tc-token yang valid.
 *                     Ini menguji gagasan patch core-lib TANPA melakukan fork Baileys.
 *   --mode diagnose : TIDAK mengirim pesan. Hanya memeriksa keadaan token dan
 *                     mencoba issuePrivacyTokens ke JID nomor telepon DAN JID LID,
 *                     mencatat hasil IQ mentah dari server apa adanya.
 *                     Aman untuk nomor fresh: tidak ada pesan yang terkirim,
 *                     jadi nomor tidak terbakar.
 *                     Latar belakang (16 Des 2026): issue dari sender fresh ke
 *                     non-kontak dibalas server dengan IQ TANPA node <tokens>,
 *                     jadi tidak ada token yang bisa disimpan sebelum kirim.
 *                     Terkonfirmasi juga dari akun mapan di hari yang sama.
 *   --mode triggers : TIDAK mengirim pesan. Menguji apakah interaksi
 *                     non-pesan (presence subscribe, foto profil, status,
 *                     profil bisnis, simpan kontak via app state) memicu
 *                     server/lawan menerbitkan tc-token untuk kita sebelum
 *                     pesan pertama. Keadaan token diperiksa setelah tiap aksi.
 *                     Aman untuk nomor fresh: tidak ada pesan yang terkirim.
 *
 * Jalankan sekali untuk setiap target (kontak vs non-kontak), misalnya:
 *   node probe.mjs --sender 62812xxxx --target 62819xxxx --mode baseline
 *   node probe.mjs --sender 62812xxxx --target 62819xxxx --mode patched
 *
 * Nilai cadangan dari env: SENDER_NUMBER, TARGET_NUMBER, PROBE_MODE, PROBE_MESSAGE.
 * Sesi autentikasi tersimpan dalam ./auth_info (beberapa file). Hapus folder itu
 * untuk melakukan pairing ulang.
 * Laporan JSON ditulis ke ./probe-report-<mode>-<target>-<timestamp>.json.
 * Kirim file laporan itu (log) ke klien sebagai bukti. JANGAN kirim kode sumber ini
 * kepada klien sebelum syarat pembayaran dan pembayaran pertama disepakati.
 */

import makeWASocket, {
	DisconnectReason,
	fetchLatestBaileysVersion,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	jidNormalizedUser,
	useMultiFileAuthState,
} from '@whiskeysockets/baileys'
import pino from 'pino'
import fs from 'node:fs'
import path from 'node:path'

// ---------------------------------------------------------------- argumen
function parseArgs() {
	// Baca argumen berformat --nama nilai; --help menjadi penanda tanpa nilai.
	const args = process.argv.slice(2)
	const out = {}
	for (let i = 0; i < args.length; i++) {
		const a = args[i]
		if (a === '--help' || a === '-h') out.help = true
		else if (a.startsWith('--')) out[a.slice(2)] = args[i + 1] ?? true
	}
	return out
}

function normPhone(raw, label) {
	if (!raw) throw new Error(`nomor ${label} wajib diisi (--${label} atau env)`)
	let d = String(raw).replace(/[^0-9]/g, '')
	// Ubah awalan lokal 0 menjadi kode negara Indonesia.
	if (d.startsWith('0')) d = '62' + d.slice(1)
	if (d.length < 10 || d.length > 15) throw new Error(`nomor ${label} tidak valid: ${raw}`)
	return d
}

function usage() {
	console.log(`
wa-blast-probe — probe kirim pesan Baileys (issue 479 + tc-token)

  node probe.mjs --sender 62812xxxx --target 62819xxxx --mode baseline
  node probe.mjs --sender 62812xxxx --target 62819xxxx --mode patched [--message "teks"]
  node probe.mjs --sender 62812xxxx --target 62819xxxx --mode diagnose
  node probe.mjs --sender 62812xxxx --target 62819xxxx --mode triggers
  node probe.mjs --sender 62812xxxx --target 62819xxxx --mode save-contact [--send true]

  --sender   nomor pengirim (fresh, dari virtusimotp) — format internasional, mis. 6281234567890
  --target   nomor tujuan (satu per jalan; ulangi untuk kontak vs non-kontak)
  --mode     baseline | patched | diagnose | triggers | save-contact   (default: baseline)
             diagnose tidak mengirim pesan; hanya issue token + catat IQ mentah
             triggers tidak mengirim pesan; uji pemicu token non-pesan
             save-contact menyimpan target sebagai kontak lalu memantau token;
             pesan hanya dikirim bila --send true
  --message  teks pesan tes (default: "Probe DayDev ...")
  --auth     folder sesi (default: ./auth_info)

  Env: SENDER_NUMBER, TARGET_NUMBER, PROBE_MODE, PROBE_MESSAGE
`)
}

const args = parseArgs()
if (args.help) {
	usage()
	process.exit(0)
}

const sender = normPhone(args.sender || process.env.SENDER_NUMBER, 'sender')
const target = normPhone(args.target || process.env.TARGET_NUMBER, 'target')
const mode = (args.mode || process.env.PROBE_MODE || 'baseline').toLowerCase()
if (!['baseline', 'patched', 'diagnose', 'triggers', 'save-contact'].includes(mode))
	throw new Error(`mode harus baseline, patched, diagnose, triggers, atau save-contact, bukan: ${mode}`)
const messageText =
	args.message || process.env.PROBE_MESSAGE || `Probe DayDev — tes kirim [${mode}] ${new Date().toISOString()}`
const authFolder = args.auth || './auth_info'
const startedAt = new Date().toISOString()

const targetPnJid = jidNormalizedUser(`${target}@s.whatsapp.net`)
const report = {
	startedAt,
	mode,
	sender,
	target,
	targetPnJid,
	baileys: '7.0.1',
	steps: {},
	send: {},
	connectionCloses: [],
}
let activeSocket

// ---------------------------------------------------------------- fungsi bantu
const log = (tag, obj) => console.log(`[${tag}]`, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2))

// Serialisasi node biner hasil IQ apa adanya untuk laporan diagnosis.
// Bytes token TIDAK dicatat mentah; hanya panjangnya.
function serializeNode(node) {
	if (!node || typeof node !== 'object') return node ?? null
	const out = { tag: node.tag, attrs: node.attrs ?? {} }
	if (node.content instanceof Uint8Array) out.content = { bytes: node.content.length }
	else if (Array.isArray(node.content)) out.content = node.content.map(serializeNode)
	else if (node.content !== undefined) out.content = String(node.content)
	return out
}
const nowSec = () => Math.floor(Date.now() / 1000)

// Hitung umur token; masa berlaku mengikuti aturan bucket 7 hari Baileys (~28 hari).
function tokenAgeDays(timestamp) {
	if (!timestamp) return null
	return Math.round((Date.now() / 1000 - Number(timestamp)) / 86400)
}

// Apakah timestamp token sudah kedaluwarsa (aturan bucket 7 hari × 4 Baileys).
function isTokenExpired(timestamp) {
	if (timestamp === null || timestamp === undefined) return true
	const ts = typeof timestamp === 'string' ? parseInt(timestamp) : timestamp
	if (isNaN(ts)) return true
	const now = Math.floor(Date.now() / 1000)
	const currentBucket = Math.floor(now / 604800)
	const cutoffBucket = currentBucket - (4 - 1)
	return ts < cutoffBucket * 604800
}

// "tokencontact" = catatan (entry) per kontak di store `tctoken` Baileys.
// DUA hal berbeda — jangan disamakan dengan tc-token:
//  - tokencontact: entry-nya ({ token, timestamp, senderTimestamp }), key LID.
//    Invalid = tidak ada entry (missing) atau timestamp kedaluwarsa (expired).
//  - tc-token: bytes token yang ditempel ke stanza pesan sebagai node <tctoken>
//    (messages-send.js:806, 823-829). Invalid = tidak ditempel, atau server menolak.
async function tokenContactState(keys, jid) {
	try {
		const data = await keys.get('tctoken', [jid])
		const entry = data?.[jid]
		if (!entry?.token?.length) return { jid, status: 'missing', present: false }
		const expired = isTokenExpired(entry.timestamp)
		return {
			jid,
			status: expired ? 'expired' : 'valid',
			present: true,
			tokenBytes: entry.token.length,
			timestamp: entry.timestamp,
			ageDays: tokenAgeDays(entry.timestamp),
			senderTimestamp: entry.senderTimestamp,
		}
	} catch (e) {
		return { jid, status: 'missing', present: false, readError: e.message }
	}
}

async function readToken(keys, jid) {
	try {
		const data = await keys.get('tctoken', [jid])
		const entry = data?.[jid]
		if (!entry?.token?.length) return { jid, present: false }
		// Jangan catat nilai token mentah; laporan hanya memuat panjang dan metadata.
		return {
			jid,
			present: true,
			tokenBytes: entry.token.length,
			timestamp: entry.timestamp,
			ageDays: tokenAgeDays(entry.timestamp),
			senderTimestamp: entry.senderTimestamp,
		}
	} catch (e) {
		return { jid, present: false, readError: e.message }
	}
}

// Simpan token penerima dari hasil IQ issuePrivacyTokens. Baileys menyimpan token
// dengan JID hasil pemetaan LID jika pemetaan tersebut tersedia.
async function storeIssuedToken(keys, result, fallbackJid, getLIDForPN) {
	const tokensNode = getBinaryNodeChild(result, 'tokens')
	if (!tokensNode) return { stored: false, reason: 'no <tokens> node in IQ result' }
	const stored = []
	for (const node of getBinaryNodeChildren(tokensNode, 'token')) {
		if (node.attrs?.type !== 'trusted_contact' || !(node.content instanceof Uint8Array)) continue
		const ts = Number(node.attrs?.t || 0)
		if (!ts) continue
		let storageJid = jidNormalizedUser(fallbackJid)
		let mappingError
		try {
			// Gunakan LID sebagai kunci penyimpanan jika PN berhasil dipetakan.
			const lid = await getLIDForPN(storageJid)
			if (lid) storageJid = jidNormalizedUser(lid)
		} catch (e) {
			mappingError = e.message
		}
		const existing = await keys.get('tctoken', [storageJid])
		const existingTs = Number(existing?.[storageJid]?.timestamp || 0)
		if (existingTs > ts) continue
		await keys.set({
			tctoken: {
				[storageJid]: {
					...existing?.[storageJid],
					token: node.content,
					timestamp: node.attrs.t,
				},
			},
		})
		stored.push({ storageJid, timestamp: node.attrs.t, tokenBytes: node.content.length, mappingError })
	}
	return { stored: stored.length > 0, entries: stored }
}

function waitForPairingReady(sock, timeoutMs = 60_000) {
	return new Promise((resolve, reject) => {
		const cleanup = () => {
			clearTimeout(timer)
			sock.ev.off('connection.update', onUpdate)
		}
		const timer = setTimeout(() => {
			cleanup()
			reject(new Error('timeout menunggu server siap untuk pairing (60 dtk)'))
		}, timeoutMs)
		const onUpdate = ({ qr, connection, lastDisconnect }) => {
			// Event QR menandakan handshake awal selesai dan server siap untuk pairing.
			if (qr) {
				cleanup()
				resolve()
			} else if (connection === 'close') {
				const code = lastDisconnect?.error?.output?.statusCode
				const reason = DisconnectReason[code] || lastDisconnect?.error?.message || 'unknown'
				cleanup()
				reject(new Error(`koneksi ditutup sebelum pairing siap: ${code || 'unknown'} (${reason})`))
			}
		}
		sock.ev.on('connection.update', onUpdate)
	})
}

function createProbeSocket(version, state, saveCreds) {
	// Socket baru memakai kredensial yang sama, termasuk setelah restartRequired.
	const sock = makeWASocket({
		version,
		auth: state,
		logger: pino({ level: 'error' }),
		printQRInTerminal: false,
		syncFullHistory: false,
		markOnlineOnConnect: false,
	})
	sock.ev.on('creds.update', saveCreds)
	activeSocket = sock
	return sock
}

function waitForConnection(sock, report, timeoutMs = 180_000) {
	return new Promise((resolve, reject) => {
		let opened = false
		const cleanup = () => {
			clearTimeout(timer)
			sock.ev.off('connection.update', onUpdate)
		}
		const timer = setTimeout(() => {
			cleanup()
			reject(new Error('timeout menunggu koneksi open (180 dtk)'))
		}, timeoutMs)
		const onUpdate = ({ connection, lastDisconnect }) => {
			if (connection === 'open') {
				if (!opened) {
					opened = true
					clearTimeout(timer)
					resolve('open')
				}
				return
			}
			if (connection !== 'close') return

			// Catat penutupan untuk laporan; 515 diperlakukan sebagai permintaan restart.
			const code = lastDisconnect?.error?.output?.statusCode
			const reason = DisconnectReason[code] || lastDisconnect?.error?.message || 'unknown'
			report.connectionCloses.push({ at: new Date().toISOString(), code, reason })
			log('CONNECTION-CLOSE', { code, reason })
			cleanup()
			// Tutup setelah open bukan hasil koneksi awal; hanya restart sebelum open yang dapat dicoba ulang.
			if (opened) return
			if (code === DisconnectReason.restartRequired) {
				resolve('restartRequired')
			} else if ([401, 403].includes(code)) {
				reject(new Error(`koneksi ditutup server: ${code} (${reason}) — kemungkinan sesi ditolak`))
			} else {
				reject(new Error(`koneksi ditutup sebelum open: ${code || 'unknown'} (${reason})`))
			}
		}
		sock.ev.on('connection.update', onUpdate)
	})
}

// ---------------------------------------------------------------- alur utama
async function main() {
	console.log(`\n== wa-blast-probe | mode=${mode} | sender=${sender} | target=${target} ==\n`)

	const { state, saveCreds } = await useMultiFileAuthState(authFolder)
	const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }))
	report.baileysVersion = version
	let sock = createProbeSocket(version, state, saveCreds)
	let connectionPromise = waitForConnection(sock, report)

	// Alur kode pairing untuk nomor yang belum terdaftar.
	if (!state.creds.registered) {
		log('PAIRING', `nomor ${sender} belum terdaftar — meminta pairing code...`)
		report.steps.pairingReadinessWaitStarted = true
		report.steps.webSocketOpenForPairing = false
		report.steps.serverPairingReady = false
		const pairingReady = waitForPairingReady(sock)
		// WebSocket terbuka saja belum cukup; tunggu juga sinyal kesiapan dari server.
		await Promise.all([sock.waitForSocketOpen(), pairingReady])
		report.steps.webSocketOpenForPairing = true
		report.steps.serverPairingReady = true
		report.steps.pairingCodeRequested = true
		const code = await sock.requestPairingCode(sender)
		console.log(`\n  >>> PAIRING CODE: ${code}  (masukkan di WhatsApp > Perangkat Tertaut > Tautkan dengan nomor telepon)\n`)
		report.steps.pairingCodeIssued = true
	}

	let connectionState = await connectionPromise
	let restartRequiredReconnects = 0
	while (connectionState === 'restartRequired') {
		if (!state.creds.registered) {
			throw new Error('server meminta restart, tetapi kredensial sesi belum tercatat sebagai terdaftar')
		}
		if (restartRequiredReconnects >= 1) {
			throw new Error('koneksi meminta restart lebih dari sekali; hentikan probe dan periksa sesi')
		}
		restartRequiredReconnects += 1
		report.steps.restartRequiredReconnects = restartRequiredReconnects
		// Setelah pairing sukses, Baileys meminta socket baru menggunakan kredensial terbaru.
		await saveCreds()
		sock = createProbeSocket(version, state, saveCreds)
		connectionPromise = waitForConnection(sock, report)
		connectionState = await connectionPromise
	}

	log('CONNECTED', `sesi terbuka sebagai ${sock.user?.id || sender}`)
	const connectedJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null
	report.steps.connectedAs = connectedJid || sock.user?.id || null
	// Cegah probe mengirim dari sesi yang berbeda dengan nomor yang diminta.
	if (!connectedJid || !connectedJid.endsWith('@s.whatsapp.net') || connectedJid.split('@')[0] !== sender) {
		throw new Error(
			`identitas sesi tidak cocok atau tidak dapat diverifikasi (diminta ${sender}, sesi ${sock.user?.id || 'tidak diketahui'})`,
		)
	}

	// --- langkah 1: pastikan nomor tujuan terdaftar di WhatsApp ------------
	let onWhatsAppError
	const wa = await sock.onWhatsApp(target).catch((e) => {
		onWhatsAppError = e
		return null
	})
	const targetExists = wa?.[0]?.exists === true
	report.steps.onWhatsApp = {
		jid: wa?.[0]?.jid,
		exists: targetExists,
		...(onWhatsAppError ? { error: onWhatsAppError.message } : {}),
	}
	log('ONWHATSAPP', report.steps.onWhatsApp)
	// Jangan mengirim jika pemeriksaan tujuan gagal atau akun tidak ditemukan.
	if (onWhatsAppError) throw new Error(`gagal memverifikasi nomor tujuan: ${onWhatsAppError.message}`)
	if (!targetExists) throw new Error('nomor tujuan tidak terverifikasi sebagai akun WhatsApp; pesan tidak dikirim')

	// --- langkah 2: cari pemetaan LID untuk nomor tujuan ------------------
	const getLIDForPN = sock.signalRepository.lidMapping.getLIDForPN.bind(sock.signalRepository.lidMapping)
	let lid = null
	let lidLookupError
	try {
		lid = await getLIDForPN(targetPnJid)
	} catch (e) {
		lidLookupError = e
	}
	report.steps.lid = {
		pn: targetPnJid,
		lid: lid || null,
		resolved: !!lid,
		...(lidLookupError ? { error: lidLookupError.message } : {}),
	}
	log('LID', report.steps.lid)

	// --- langkah 3: periksa tc-token + tokencontact untuk penerima ---------
	// tokencontact = entry per kontak; tc-token = bytes yang ditempel ke pesan.
	const tcJid = lid ? jidNormalizedUser(lid) : targetPnJid
	report.steps.tcTokenBefore = await readToken(sock.authState.keys, tcJid)
	report.steps.tokenContact = await tokenContactState(sock.authState.keys, tcJid)
	report.steps.tcToken = {
		jid: tcJid,
		present: report.steps.tokenContact.present && (report.steps.tokenContact.tokenBytes ?? 0) > 0,
		tokenBytes: report.steps.tokenContact.tokenBytes ?? 0,
		attachedToMessage: report.steps.tokenContact.status === 'valid',
		note: 'penempelan juga tergantung server prop privacyTokenOn1to1',
	}
	if (tcJid !== targetPnJid) {
		report.steps.tcTokenBeforePn = await readToken(sock.authState.keys, targetPnJid)
		report.steps.tokenContactPn = await tokenContactState(sock.authState.keys, targetPnJid)
	}
	log('TCTOKEN-BEFORE', report.steps.tcTokenBefore)
	log('TOKENCONTACT-BEFORE', report.steps.tokenContact)
	log('TC-TOKEN', report.steps.tcToken)

	// Catat server props yang mengatur perilaku tc-token.
	report.steps.serverProps = {
		privacyTokenOn1to1: sock.serverProps?.privacyTokenOn1to1 ?? null,
		lidTrustedTokenIssueToLid: sock.serverProps?.lidTrustedTokenIssueToLid ?? null,
	}
	log('SERVER-PROPS', report.steps.serverProps)

	// --- mode diagnose: issue token saja, TANPA mengirim pesan ------------
	// Tujuannya memisahkan variabel penolakan server: bentuk JID (nomor
	// telepon vs LID) dan isi IQ mentah. Nomor pengirim tidak terbakar.
	if (mode === 'diagnose') {
		report.steps.messageSend = { attempted: false, disabled: true }
		const attempts = [{ label: 'pn', issueJid: targetPnJid }]
		if (lid) attempts.push({ label: 'lid', issueJid: jidNormalizedUser(lid) })
		report.steps.tokenIssuanceAttempts = []
		for (const attempt of attempts) {
			const ts = nowSec()
			log('DIAGNOSE-ISSUE', `issuePrivacyTokens ke ${attempt.issueJid} (${attempt.label})...`)
			try {
				const result = await sock.issuePrivacyTokens([attempt.issueJid], ts)
				const stored = await storeIssuedToken(sock.authState.keys, result, tcJid, getLIDForPN)
				const entry = {
					...attempt,
					timestamp: ts,
					rawResult: serializeNode(result),
					hasTokensNode: !!getBinaryNodeChild(result, 'tokens'),
					stored,
					tcTokenAfter: await readToken(sock.authState.keys, tcJid),
				}
				report.steps.tokenIssuanceAttempts.push(entry)
				log('DIAGNOSE-ISSUE-RESULT', entry)
			} catch (e) {
				const entry = {
					...attempt,
					timestamp: ts,
					error: e.message,
					statusCode: e?.output?.statusCode,
				}
				report.steps.tokenIssuanceAttempts.push(entry)
				log('DIAGNOSE-ISSUE-ERROR', entry)
			}
		}
		report.steps.tcTokenAfterDiagnose = await readToken(sock.authState.keys, tcJid)
		report.steps.tokenContactAfterDiagnose = await tokenContactState(sock.authState.keys, tcJid)
		const fname = `probe-report-diagnose-${target}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
		fs.writeFileSync(path.join(process.cwd(), fname), JSON.stringify(report, null, 2))
		console.log(`\n== RINGKASAN DIAGNOSE ==`)
		for (const a of report.steps.tokenIssuanceAttempts) {
			console.log(
				`issue ke ${a.label} (${a.issueJid}): ${a.error ? `ERROR ${a.error}` : `node <tokens> ${a.hasTokensNode ? 'ADA' : 'TIDAK ADA'}, tersimpan: ${a.stored?.stored ? 'YA' : 'TIDAK'}`}`,
			)
		}
		console.log(`tc-token sesudah diagnose: ${report.steps.tcTokenAfterDiagnose.present ? 'ada' : 'TIDAK ADA'}`)
		console.log(`pesan dikirim: TIDAK (mode diagnose)`)
		console.log(`laporan         : ${fname}\n`)
		try {
			sock.end()
		} catch (e) {
			console.error(`[SOCKET-CLOSE-ERROR] ${e.message}`)
		}
		process.exit(0)
	}

	// --- mode triggers: uji pemicu token non-pesan, TANPA mengirim pesan --
	// tc-token diterbitkan lawan bicara dan tiba lewat notifikasi setelah
	// kontak pertama. Mode ini menguji apakah interaksi non-pesan bisa
	// memicu penerbitan itu lebih dulu. Keadaan token diperiksa setelah
	// tiap aksi, dengan jeda agar notifikasi sempat tiba dan tersimpan.
	if (mode === 'triggers') {
		report.steps.messageSend = { attempted: false, disabled: true }
		const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
		const waitMs = Number(args.wait || 8000)
		const actions = [
			{
				label: 'presenceSubscribe',
				run: () => sock.presenceSubscribe(targetPnJid),
			},
			{
				label: 'profilePictureUrl',
				run: async () => {
					const url = await sock.profilePictureUrl(targetPnJid, 'image')
					return { hasUrl: !!url }
				},
			},
			{
				label: 'fetchStatus',
				run: async () => {
					const st = await sock.fetchStatus(targetPnJid)
					return { hasStatus: !!st?.status }
				},
			},
			{
				label: 'getBusinessProfile',
				run: async () => {
					const bp = await sock.getBusinessProfile(targetPnJid)
					return { hasBusinessProfile: !!bp }
				},
			},
			{
				label: 'addOrEditContact',
				run: () =>
					sock.addOrEditContact(targetPnJid, {
						fullName: 'Probe Target',
						firstName: 'Probe',
						saveOnPrimaryAddressbook: true,
						pnJid: targetPnJid,
						...(lid ? { lidJid: jidNormalizedUser(lid) } : {}),
					}),
			},
		]
		report.steps.triggerAttempts = []
		for (const action of actions) {
			log('TRIGGER', `${action.label} ke ${targetPnJid}...`)
			const entry = { label: action.label }
			try {
				const detail = await action.run()
				entry.ok = true
				if (detail && typeof detail === 'object') entry.detail = detail
			} catch (e) {
				entry.ok = false
				entry.error = e.message
				entry.statusCode = e?.output?.statusCode
			}
			await sleep(waitMs)
			entry.tcTokenAfter = await readToken(sock.authState.keys, tcJid)
			entry.tokenContactAfter = await tokenContactState(sock.authState.keys, tcJid)
			report.steps.triggerAttempts.push(entry)
			log('TRIGGER-RESULT', entry)
			if (entry.tcTokenAfter.present) {
				log('TRIGGER', `tc-token MUNCUL setelah ${action.label}; hentikan rangkaian agar pemicunya jelas`)
				break
			}
		}
		// Jeda akhir: notifikasi token bisa tiba terlambat.
		await sleep(waitMs)
		report.steps.tcTokenAfterTriggers = await readToken(sock.authState.keys, tcJid)
		report.steps.tokenContactAfterTriggers = await tokenContactState(sock.authState.keys, tcJid)
		const fname = `probe-report-triggers-${target}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
		fs.writeFileSync(path.join(process.cwd(), fname), JSON.stringify(report, null, 2))
		console.log(`\n== RINGKASAN TRIGGERS ==`)
		for (const a of report.steps.triggerAttempts) {
			console.log(
				`${a.label}: ${a.ok ? 'ok' : `ERROR ${a.error}`}, tc-token sesudahnya: ${a.tcTokenAfter.present ? 'ADA' : 'TIDAK ADA'}`,
			)
		}
		console.log(`tc-token akhir: ${report.steps.tcTokenAfterTriggers.present ? 'ada' : 'TIDAK ADA'}`)
		console.log(`pesan dikirim: TIDAK (mode triggers)`)
		console.log(`laporan         : ${fname}\n`)
		try {
			sock.end()
		} catch (e) {
			console.error(`[SOCKET-CLOSE-ERROR] ${e.message}`)
		}
		process.exit(0)
	}

	// --- mode save-contact: reproduce simpan nomor dulu, TANPA kirim ------
	// Menguji klaim bahwa menyimpan nomor tujuan sebagai kontak sebelum
	// kirim membuat tc-token tersedia. Kontak disimpan via app state,
	// lalu keadaan token dipantau berkala. Pesan hanya dikirim bila
	// --send true diberikan secara eksplisit.
	if (mode === 'save-contact') {
		const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
		const pollMs = Number(args.poll || 10000)
		const polls = Number(args.polls || 12)
		report.steps.messageSend = { attempted: false, disabled: args.send !== 'true' }
		log('SAVE-CONTACT', `menyimpan ${targetPnJid} sebagai kontak...`)
		try {
			await sock.addOrEditContact(targetPnJid, {
				fullName: 'Probe Target',
				firstName: 'Probe',
				saveOnPrimaryAddressbook: true,
				pnJid: targetPnJid,
				...(lid ? { lidJid: jidNormalizedUser(lid) } : {}),
			})
			report.steps.contactSaved = { ok: true }
		} catch (e) {
			report.steps.contactSaved = { ok: false, error: e.message, statusCode: e?.output?.statusCode }
		}
		log('SAVE-CONTACT-RESULT', report.steps.contactSaved)
		try {
			await sock.resyncAppState(['regular'])
			report.steps.appStateResync = { ok: true }
		} catch (e) {
			report.steps.appStateResync = { ok: false, error: e.message }
		}
		report.steps.tokenPolls = []
		for (let i = 1; i <= polls; i++) {
			await sleep(pollMs)
			const entry = {
				poll: i,
				afterMs: i * pollMs,
				tcToken: await readToken(sock.authState.keys, tcJid),
				tokenContact: await tokenContactState(sock.authState.keys, tcJid),
			}
			report.steps.tokenPolls.push(entry)
			log('TOKEN-POLL', entry)
			if (entry.tcToken.present) break
		}
		report.steps.tcTokenAfterSaveContact = await readToken(sock.authState.keys, tcJid)
		report.steps.tokenContactAfterSaveContact = await tokenContactState(sock.authState.keys, tcJid)
		if (args.send === 'true') {
			report.steps.messageSend = { attempted: true, disabled: false }
			const sentAt = Date.now()
			try {
				const res = await sock.sendMessage(targetPnJid, { text: messageText })
				report.send = { ok: true, messageId: res?.key?.id, status: res?.status, latencyMs: Date.now() - sentAt }
			} catch (e) {
				report.send = { ok: false, error: e.message, statusCode: e?.output?.statusCode, latencyMs: Date.now() - sentAt }
			}
			log('SEND-RESULT', report.send)
			await sleep(15000)
			report.steps.tcTokenAfterSend = await readToken(sock.authState.keys, tcJid)
			report.steps.tokenContactAfterSend = await tokenContactState(sock.authState.keys, tcJid)
		}
		const fname = `probe-report-save-contact-${target}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
		fs.writeFileSync(path.join(process.cwd(), fname), JSON.stringify(report, null, 2))
		console.log(`\n== RINGKASAN SAVE-CONTACT ==`)
		console.log(`kontak tersimpan: ${report.steps.contactSaved.ok ? 'YA' : `GAGAL ${report.steps.contactSaved.error}`}`)
		console.log(`tc-token setelah simpan kontak + pantau: ${report.steps.tcTokenAfterSaveContact.present ? 'ADA' : 'TIDAK ADA'}`)
		console.log(`pesan dikirim: ${report.steps.messageSend.attempted ? 'YA' : 'TIDAK'}`)
		if (report.steps.messageSend.attempted) {
			console.log(`hasil kirim: ${report.send.ok ? `ok (${report.send.messageId})` : `ERROR ${report.send.error}`}`)
			console.log(`tc-token setelah kirim: ${report.steps.tcTokenAfterSend.present ? 'ADA' : 'TIDAK ADA'}`)
		}
		console.log(`laporan         : ${fname}\n`)
		try {
			sock.end()
		} catch (e) {
			console.error(`[SOCKET-CLOSE-ERROR] ${e.message}`)
		}
		process.exit(0)
	}
	// Mode patched hanya valid bila token awal belum ada dan dapat diperiksa.
	if (mode === 'patched' && report.steps.tcTokenBefore.readError) {
		throw new Error(
			`mode patched dibatalkan: gagal membaca tc-token sebelum pengujian: ${report.steps.tcTokenBefore.readError}`,
		)
	}
	if (mode === 'patched' && report.steps.tcTokenBefore.present) {
		throw new Error(
			'mode patched dibatalkan: tc-token sudah ada sebelum pengujian; gunakan sesi auth terisolasi yang belum memiliki token',
		)
	}

	// --- langkah 4 (hanya mode patched): terbitkan token sebelum mengirim --
	if (mode === 'patched') {
		const issueToLid = sock.serverProps?.lidTrustedTokenIssueToLid === true
		const issueJid = issueToLid && lid ? jidNormalizedUser(lid) : targetPnJid
		const ts = nowSec()
		log('ISSUE-TOKEN', `menerbitkan tc-token dulu ke ${issueJid} (issueToLid=${issueToLid})...`)
		try {
			const result = await sock.issuePrivacyTokens([issueJid], ts)
			report.steps.tokenIssuance = {
				issueJid,
				timestamp: ts,
				resultTag: result?.tag,
				rawResult: serializeNode(result),
				hasTokensNode: !!getBinaryNodeChild(result, 'tokens'),
			}
			const stored = await storeIssuedToken(sock.authState.keys, result, tcJid, getLIDForPN)
			report.steps.tokenIssuance.stored = stored
			log('ISSUE-TOKEN-RESULT', stored)
		} catch (e) {
			report.steps.tokenIssuance = {
				issueJid,
				timestamp: ts,
				error: e.message,
				statusCode: e?.output?.statusCode,
			}
			log('ISSUE-TOKEN-ERROR', e.message)
		}
		report.steps.tcTokenAfterIssue = await readToken(sock.authState.keys, tcJid)
		log('TCTOKEN-AFTER-ISSUE', report.steps.tcTokenAfterIssue)
		if (!report.steps.tokenIssuance.stored?.stored || !report.steps.tcTokenAfterIssue.present) {
			throw new Error('mode patched dibatalkan: tc-token tidak berhasil diterbitkan dan disimpan; pesan tidak dikirim')
		}
		// Hitung ulang status penempelan SETELAH issue: nilai awal di langkah 3
		// selalu "tidak ditempel" untuk sesi fresh, jadi ringkasan mode patched
		// akan salah baca kalau tidak diperbarui di sini sebelum pengiriman.
		report.steps.tokenContactAfterIssue = await tokenContactState(sock.authState.keys, tcJid)
		report.steps.tcToken = {
			jid: tcJid,
			present: report.steps.tokenContactAfterIssue.present && (report.steps.tokenContactAfterIssue.tokenBytes ?? 0) > 0,
			tokenBytes: report.steps.tokenContactAfterIssue.tokenBytes ?? 0,
			attachedToMessage: report.steps.tokenContactAfterIssue.status === 'valid',
			note: 'dihitung ulang setelah issuePrivacyTokens, sebelum pengiriman; penempelan juga tergantung server prop privacyTokenOn1to1',
		}
		log('TOKENCONTACT-AFTER-ISSUE', report.steps.tokenContactAfterIssue)
		log('TC-TOKEN-AFTER-ISSUE', report.steps.tcToken)
	}

	// --- langkah 5: kirim SATU pesan tes ----------------------------------
	const receipts = []
	const recordReceipts = (updates, event) => {
		// Kedua event Baileys mengirim daftar pembaruan, bukan objek berisi messages.
		for (const item of Array.isArray(updates) ? updates : []) {
			if (item.key?.id) {
				receipts.push({
					id: item.key.id,
					event,
					status: item.update?.status,
					receiptType: item.receipt?.type,
					at: new Date().toISOString(),
				})
			}
		}
	}
	sock.ev.on('messages.update', (updates) => recordReceipts(updates, 'messages.update'))
	sock.ev.on('message-receipt.update', (updates) => recordReceipts(updates, 'message-receipt.update'))

	const t0 = Date.now()
	try {
		const res = await sock.sendMessage(targetPnJid, { text: messageText })
		report.send = { ok: true, id: res?.key?.id, remoteJid: res?.key?.remoteJid, ms: Date.now() - t0 }
		log('SEND-OK', report.send)
	} catch (e) {
		report.send = {
			ok: false,
			ms: Date.now() - t0,
			errorMessage: e?.message,
			statusCode: e?.output?.statusCode,
			stackTop: e?.stack?.split('\n').slice(0, 5),
		}
		log('SEND-ERROR', report.send)
	}

	// Beri waktu agar receipt sempat diterima.
	await new Promise((r) => setTimeout(r, 15_000))
	// Hanya receipt pesan probe ini — history sync juga memancarkan messages.update
	// untuk chat lain, jadi saring yang bukan id pesan kita.
	report.send.receipts = receipts.filter((r) => r.id === report.send.id)

	// --- langkah 6: periksa keadaan token dan LID setelah pengiriman -------
	report.steps.tcTokenAfterSend = await readToken(sock.authState.keys, tcJid)
	report.steps.tokenContactAfterSend = await tokenContactState(sock.authState.keys, tcJid)
	try {
		report.steps.lidAfterSend = { lid: (await getLIDForPN(targetPnJid)) || null }
	} catch (e) {
		report.steps.lidAfterSend = { error: e.message }
	}
	log('TCTOKEN-AFTER-SEND', report.steps.tcTokenAfterSend)
	log('LID-AFTER-SEND', report.steps.lidAfterSend)

	// --- tulis laporan -----------------------------------------------------
	const fname = `probe-report-${mode}-${target}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
	fs.writeFileSync(path.join(process.cwd(), fname), JSON.stringify(report, null, 2))
	console.log(`\n== RINGKASAN ==`)
	console.log(`mode            : ${mode}`)
	console.log(`target ada di WA: ${targetExists}`)
	console.log(`LID ter-resolve : ${lid || '(tidak ada)'}`)
	console.log(`tc-token sebelum: ${report.steps.tcTokenBefore.present ? `ada (${report.steps.tcTokenBefore.tokenBytes} byte, umur ~${report.steps.tcTokenBefore.ageDays} hari)` : 'TIDAK ADA'}`)
	console.log(`tokencontact sebelum: ${report.steps.tokenContact.status}`)
	console.log(`tc-token ditempel ke pesan: ${report.steps.tcToken.attachedToMessage ? 'YA' : 'TIDAK'}`)
	if (mode === 'patched') {
		console.log(`tc-token sesudah issue: ${report.steps.tcTokenAfterIssue?.present ? 'ada' : 'TIDAK ADA'}`)
	}
	console.log(`kirim           : ${report.send.ok ? `BERHASIL (id ${report.send.id})` : `GAGAL — ${report.send.errorMessage}`}`)
	console.log(`laporan         : ${fname}\n`)

	try {
		sock.end()
	} catch (e) {
		console.error(`[SOCKET-CLOSE-ERROR] ${e.message}`)
	}
	process.exit(report.send.ok ? 0 : 2)
}

main().catch((e) => {
	console.error(`\n[PROBE-FAILED] ${e.message}`)
	report.fatalError = e.message
	report.fatalErrorDetails = {
		name: e?.name,
		statusCode: e?.output?.statusCode,
		code: e?.code,
		stackTop: e?.stack?.split('\n').slice(0, 5),
	}
	if (activeSocket) {
		try {
			activeSocket.end()
		} catch (closeError) {
			console.error(`[SOCKET-CLOSE-ERROR] ${closeError.message}`)
		}
	}
	try {
		fs.writeFileSync(
			path.join(process.cwd(), `probe-report-${mode}-${target}-FAILED.json`),
			JSON.stringify(report, null, 2),
		)
	} catch (writeError) {
		console.error(`[PROBE-REPORT-ERROR] gagal menulis laporan kegagalan: ${writeError.message}`)
	}
	process.exit(1)
})
