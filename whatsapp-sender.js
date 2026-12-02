import { chromium } from 'playwright';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SESSIONS_ROOT = path.join(__dirname, 'data', 'whatsapp-session');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(min, max) {
  const lo = Math.max(1, Math.min(min, max));
  const hi = Math.max(lo, max);
  return Math.floor(Math.random() * (hi - lo + 1)) + lo;
}

function sanitizeAccountId(raw = 'principal') {
  const clean = String(raw || 'principal')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 32);
  return clean || 'principal';
}

function findSystemBrowserExecutable() {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ];
  for (const exe of candidates) {
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

class WhatsAppAutoSender extends EventEmitter {
  constructor() {
    super();
    this.context = null;
    this.page = null;
    this.loginWatchTimer = null;
    this.activeAccountDir = null;

    // Live state exposed to the frontend
    this.state = {
      status: 'idle', // idle | launching | waiting_qr | connected | sending | paused | completed | stopped | error
      accountId: 'principal',
      isBrowserOpen: false,
      isConnected: false,
      sectionId: null,
      sectionName: '',
      total: 0,
      currentIndex: 0,
      sentCount: 0,
      invalidCount: 0,
      failedCount: 0,
      currentContact: null, // { contactId, name, phone, stepIndex, totalSteps }
      countdownSeconds: 0,
      minDelaySec: 10,
      maxDelaySec: 18,
      betweenMsgMinSec: 2,
      betweenMsgMaxSec: 4,
      lastError: null,
      logs: []
    };

    this.stopRequested = false;
    this.pauseRequested = false;
    this.isRunningCampaign = false;
    this.isSendingSingle = false;
    this.onContactUpdate = null;
  }

  setContactUpdateHandler(fn) {
    this.onContactUpdate = fn;
  }

  getState() {
    return {
      ...this.state,
      logs: this.state.logs.slice(-50)
    };
  }

  addLog(message, level = 'info') {
    const time = new Date().toLocaleTimeString('es-AR', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
    this.state.logs.push({ time, message, level });
    if (this.state.logs.length > 80) {
      this.state.logs = this.state.logs.slice(-80);
    }
    this.emitState();
  }

  emitState() {
    this.emit('state', this.getState());
  }

  getSessionDir(accountId) {
    const safeId = sanitizeAccountId(accountId || this.state.accountId);
    return path.join(SESSIONS_ROOT, safeId);
  }

  async ensureBrowser(accountId = null) {
    const targetAccount = sanitizeAccountId(accountId || this.state.accountId);
    const targetDir = this.getSessionDir(targetAccount);

    // If user switched to a different WhatsApp account while another browser is open, close previous one cleanly
    if (this.context && this.activeAccountDir && this.activeAccountDir !== targetDir) {
      this.addLog(`Cambiando a la cuenta de WhatsApp "${targetAccount}"...`);
      await this.disconnect(false);
    }

    this.state.accountId = targetAccount;

    if (this.context && this.page && !this.page.isClosed()) {
      return this.page;
    }

    this.state.status = 'launching';
    this.state.lastError = null;
    this.addLog(`Abriendo WhatsApp Web (cuenta: ${targetAccount})...`);

    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    // Remove stale lock files if a previous process exited abruptly
    for (const lockName of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      const lockPath = path.join(targetDir, lockName);
      if (fs.existsSync(lockPath)) {
        try {
          fs.unlinkSync(lockPath);
        } catch {}
      }
    }

    const commonOpts = {
      headless: false,
      viewport: { width: 1120, height: 760 },
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-first-run',
        '--no-default-browser-check'
      ]
    };

    let launchedContext = null;
    let lastErr = null;

    // Try system Edge / Chrome first so NO extra Chromium download is required on any Windows PC
    const launchAttempts = [
      { label: 'Microsoft Edge', opts: { ...commonOpts, channel: 'msedge' } },
      { label: 'Google Chrome', opts: { ...commonOpts, channel: 'chrome' } }
    ];

    const systemExe = findSystemBrowserExecutable();
    if (systemExe) {
      launchAttempts.push({
        label: path.basename(systemExe),
        opts: { ...commonOpts, executablePath: systemExe }
      });
    }

    launchAttempts.push({ label: 'Chromium', opts: commonOpts });

    for (const attempt of launchAttempts) {
      try {
        launchedContext = await chromium.launchPersistentContext(targetDir, attempt.opts);
        this.addLog(`Navegador iniciado (${attempt.label}).`);
        break;
      } catch (err) {
        lastErr = err;
      }
    }

    if (!launchedContext) {
      this.state.status = 'error';
      this.state.lastError =
        'No se pudo abrir Microsoft Edge ni Chrome. Verificá que tengas Edge o Chrome instalado.';
      this.addLog(`Error iniciando navegador: ${lastErr?.message || 'desconocido'}`, 'error');
      throw new Error(this.state.lastError);
    }

    this.context = launchedContext;
    this.activeAccountDir = targetDir;
    this.state.isBrowserOpen = true;

    const existingPages = this.context.pages();
    this.page = existingPages.length > 0 ? existingPages[0] : await this.context.newPage();

    this.page.on('dialog', async (dialog) => {
      try {
        await dialog.accept();
      } catch {}
    });

    this.context.on('close', () => {
      this.context = null;
      this.page = null;
      this.activeAccountDir = null;
      this.stopLoginWatcher();
      this.state.isBrowserOpen = false;
      this.state.isConnected = false;
      this.state.countdownSeconds = 0;
      this.state.currentContact = null;
      if (this.isRunningCampaign) {
        this.stopRequested = true;
        this.state.status = 'stopped';
        this.addLog('Ventana de WhatsApp Web cerrada. Campaña detenida.', 'warn');
      } else {
        this.state.status = 'idle';
      }
      this.emitState();
    });

    const currentUrl = this.page.url() || '';
    if (!currentUrl.includes('web.whatsapp.com')) {
      await this.page.goto('https://web.whatsapp.com', {
        waitUntil: 'domcontentloaded',
        timeout: 45000
      });
    }

    return this.page;
  }

  async checkLoginStatus() {
    if (!this.page || this.page.isClosed()) {
      return { loggedIn: false, needsQr: false };
    }

    try {
      return await this.page.evaluate(() => {
        const loggedInSelectors = [
          '#pane-side',
          '[data-testid="chat-list"]',
          '[data-testid="chatlist-header"]',
          'div[aria-label="Lista de chats"]',
          'div[aria-label="Chat list"]',
          'div[contenteditable="true"][data-tab="3"]',
          'span[data-icon="new-chat-outline"]',
          'span[data-icon="chat"]'
        ];

        const loggedIn = loggedInSelectors.some((sel) => Boolean(document.querySelector(sel)));
        if (loggedIn) {
          return { loggedIn: true, needsQr: false };
        }

        const qrSelectors = ['canvas[aria-label]', '[data-testid="qrcode"]', 'div[data-ref]'];
        const hasQrCanvas = qrSelectors.some((sel) => Boolean(document.querySelector(sel)));
        const bodyText = (document.body?.innerText || '').toLowerCase();
        const hasQrText =
          bodyText.includes('vincular un dispositivo') ||
          bodyText.includes('escanea el código qr') ||
          bodyText.includes('escaneá el código qr') ||
          bodyText.includes('link with phone number') ||
          bodyText.includes('scan the qr');

        return { loggedIn: false, needsQr: hasQrCanvas || hasQrText };
      });
    } catch {
      return { loggedIn: false, needsQr: false };
    }
  }

  startLoginWatcher() {
    this.stopLoginWatcher();
    this.loginWatchTimer = setInterval(async () => {
      if (!this.page || this.page.isClosed()) {
        this.stopLoginWatcher();
        return;
      }
      if (this.isRunningCampaign || this.isSendingSingle) return;

      const status = await this.checkLoginStatus();
      if (status.loggedIn && !this.state.isConnected) {
        this.state.isConnected = true;
        this.state.status = 'connected';
        this.addLog(`WhatsApp Web conectado (${this.state.accountId}) y listo para enviar.`, 'success');
      } else if (!status.loggedIn && status.needsQr && this.state.status !== 'waiting_qr') {
        this.state.isConnected = false;
        this.state.status = 'waiting_qr';
        this.addLog('Escaneá el código QR en la ventana de WhatsApp Web para vincular tu cuenta.');
      }
    }, 1500);
  }

  stopLoginWatcher() {
    if (this.loginWatchTimer) {
      clearInterval(this.loginWatchTimer);
      this.loginWatchTimer = null;
    }
  }

  async connect(accountId = null) {
    const page = await this.ensureBrowser(accountId);
    try {
      await page.bringToFront();
    } catch {}

    for (let i = 0; i < 8; i++) {
      const check = await this.checkLoginStatus();
      if (check.loggedIn) {
        this.state.isConnected = true;
        this.state.status = 'connected';
        this.addLog(`Sesión de WhatsApp Web activa (${this.state.accountId}).`, 'success');
        this.startLoginWatcher();
        return this.getState();
      }
      if (check.needsQr) {
        this.state.isConnected = false;
        this.state.status = 'waiting_qr';
        this.addLog('Escaneá el código QR en la ventana de WhatsApp Web que se abrió.');
        this.startLoginWatcher();
        return this.getState();
      }
      await sleep(700);
    }

    this.state.status = 'waiting_qr';
    this.addLog('Esperando inicio de sesión en WhatsApp Web (escaneá el QR si aparece).');
    this.startLoginWatcher();
    return this.getState();
  }

  async waitForLogin(maxWaitMs = 180000) {
    const start = Date.now();
    let notifiedQr = false;

    while (Date.now() - start < maxWaitMs) {
      if (this.stopRequested) return false;
      if (!this.page || this.page.isClosed()) return false;

      const check = await this.checkLoginStatus();
      if (check.loggedIn) {
        this.state.isConnected = true;
        return true;
      }

      if (check.needsQr && !notifiedQr) {
        notifiedQr = true;
        this.state.isConnected = false;
        this.state.status = 'waiting_qr';
        this.addLog('Escaneá el código QR en la ventana de WhatsApp Web para continuar...', 'warn');
        try {
          await this.page.bringToFront();
        } catch {}
      }

      await sleep(1000);
    }

    return false;
  }

  async disconnect(clearSession = false, accountId = null) {
    const targetAccount = sanitizeAccountId(accountId || this.state.accountId);
    const targetDir = this.getSessionDir(targetAccount);

    this.stopRequested = true;
    this.pauseRequested = false;
    this.stopLoginWatcher();

    if (this.context) {
      try {
        await this.context.close();
      } catch {}
      this.context = null;
      this.page = null;
      this.activeAccountDir = null;
    }

    if (clearSession && fs.existsSync(targetDir)) {
      await sleep(450);
      try {
        fs.rmSync(targetDir, { recursive: true, force: true });
      } catch (err) {
        this.addLog(`Aviso limpiando sesión: ${err.message}`, 'warn');
      }
    }

    this.isRunningCampaign = false;
    this.isSendingSingle = false;
    this.state.isBrowserOpen = false;
    this.state.isConnected = false;
    this.state.status = 'idle';
    this.state.countdownSeconds = 0;
    this.state.currentContact = null;
    this.addLog(
      clearSession
        ? `Sesión de WhatsApp "${targetAccount}" cerrada y borrada. Podés vincular otra cuenta.`
        : 'Ventana de WhatsApp Web cerrada.'
    );
    return this.getState();
  }

  /**
   * Types and sends a message directly into the currently open WhatsApp Web chat composer.
   */
  async typeAndSendInCurrentChat(page, text) {
    const cleanText = String(text || '').trim();
    if (!cleanText) return true;

    const composer = page
      .locator(
        'footer div[contenteditable="true"][data-tab="10"], footer div[contenteditable="true"][role="textbox"], footer div[contenteditable="true"]'
      )
      .first();

    await composer.waitFor({ state: 'visible', timeout: 12000 });
    await composer.click();
    await sleep(250);

    const lines = cleanText.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]) {
        // Slight human-like insertion
        await page.keyboard.insertText(lines[i]);
      }
      if (i < lines.length - 1) {
        await page.keyboard.down('Shift');
        await page.keyboard.press('Enter');
        await page.keyboard.up('Shift');
      }
    }

    await sleep(450);

    // Click send button or press Enter
    const clicked = await page
      .evaluate(() => {
        const sendSelectors = [
          'button[data-testid="compose-btn-send"]',
          'button[aria-label="Enviar"]',
          'button[aria-label="Send"]',
          'span[data-icon="send"]',
          'span[data-icon="wds-ic-send-filled"]'
        ];
        for (const sel of sendSelectors) {
          const el = document.querySelector(sel);
          if (el) {
            const btn = el.closest('button') || el;
            btn.click();
            return true;
          }
        }
        return false;
      })
      .catch(() => false);

    if (!clicked) {
      await page.keyboard.press('Enter');
    }

    await sleep(900);

    // Verify composer cleared; if not, press Enter once as fallback
    const stillHasText = await page
      .evaluate(() => {
        const c =
          document.querySelector('footer div[contenteditable="true"][data-tab="10"]') ||
          document.querySelector('footer div[contenteditable="true"]');
        return c ? (c.innerText || '').trim().length > 0 : false;
      })
      .catch(() => false);

    if (stillHasText) {
      await composer.click().catch(() => {});
      await page.keyboard.press('Enter').catch(() => {});
      await sleep(800);
    }

    return true;
  }

  /**
   * Sends a sequence of 1 or more messages to a single phone number in the same open chat.
   */
  async sendMessagesToPhone(phone, messagesInput, accountId = null, onStepProgress = null) {
    const cleanPhone = String(phone || '').replace(/\D/g, '');
    if (!cleanPhone || cleanPhone.length < 7) {
      return { status: 'invalid', reason: 'Teléfono incompleto o inválido' };
    }

    const msgList = (Array.isArray(messagesInput) ? messagesInput : [messagesInput])
      .map((m) => String(m || '').trim())
      .filter(Boolean);

    if (msgList.length === 0) {
      return { status: 'error', reason: 'No hay mensaje configurado para enviar' };
    }

    const page = await this.ensureBrowser(accountId);
    const firstMessage = msgList[0];
    const targetUrl = `https://web.whatsapp.com/send?phone=${cleanPhone}&text=${encodeURIComponent(
      firstMessage
    )}`;

    try {
      await page.goto(targetUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 45000
      });
    } catch (err) {
      return { status: 'error', reason: `No cargó WhatsApp Web: ${err.message}` };
    }

    // Poll up to 32 seconds for chat to load, invalid popup, or QR screen
    const maxWaitMs = 32000;
    const startTime = Date.now();
    let composerReadySince = null;
    let firstSent = false;

    while (Date.now() - startTime < maxWaitMs) {
      if (this.stopRequested) {
        return { status: 'stopped', reason: 'Detenido por el usuario' };
      }
      if (!page || page.isClosed()) {
        return { status: 'stopped', reason: 'Ventana cerrada' };
      }

      const probe = await page
        .evaluate(() => {
          // 1. Check invalid phone dialog / popup
          const dialogs = Array.from(
            document.querySelectorAll(
              'div[data-animate-modal-popup="true"], div[role="dialog"], [data-testid="popup-contents"]'
            )
          );
          for (const dlg of dialogs) {
            const txt = (dlg.innerText || '').toLowerCase();
            if (
              txt.includes('inválido') ||
              txt.includes('invalid') ||
              txt.includes('no está en whatsapp') ||
              txt.includes("isn't on whatsapp") ||
              txt.includes('no se pudo encontrar') ||
              txt.includes('url no es v')
            ) {
              const okBtn = dlg.querySelector('button');
              if (okBtn) okBtn.click();
              return { kind: 'invalid', text: txt.slice(0, 140) };
            }
          }

          // 2. Check if logged out (QR visible)
          if (
            document.querySelector('canvas[aria-label]') ||
            document.querySelector('[data-testid="qrcode"]')
          ) {
            return { kind: 'qr' };
          }

          // 3. Check send button directly
          const sendSelectors = [
            'button[data-testid="compose-btn-send"]',
            'button[aria-label="Enviar"]',
            'button[aria-label="Send"]',
            'span[data-icon="send"]',
            'span[data-icon="wds-ic-send-filled"]'
          ];

          for (const sel of sendSelectors) {
            const el = document.querySelector(sel);
            if (el) {
              const rect = el.getBoundingClientRect();
              if (rect.width > 0 && rect.height > 0) {
                return { kind: 'send_ready', selector: sel };
              }
            }
          }

          // 4. Check if footer composer is mounted
          const composer =
            document.querySelector('footer div[contenteditable="true"][data-tab="10"]') ||
            document.querySelector('footer div[contenteditable="true"][role="textbox"]') ||
            document.querySelector('footer div[contenteditable="true"]');
          if (composer) {
            const rect = composer.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
              return {
                kind: 'composer_ready',
                hasText: (composer.innerText || '').trim().length > 0
              };
            }
          }

          return { kind: 'loading' };
        })
        .catch(() => ({ kind: 'loading' }));

      if (probe.kind === 'invalid') {
        return { status: 'invalid', reason: 'Número sin cuenta de WhatsApp' };
      }

      if (probe.kind === 'qr') {
        this.state.isConnected = false;
        this.state.status = 'waiting_qr';
        const loggedBack = await this.waitForLogin(180000);
        if (!loggedBack) {
          return { status: 'error', reason: 'Sesión de WhatsApp no iniciada' };
        }
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
        continue;
      }

      if (probe.kind === 'send_ready') {
        if (onStepProgress) onStepProgress(1, msgList.length);
        await sleep(750);

        const clicked = await page
          .evaluate(() => {
            const sendSelectors = [
              'button[data-testid="compose-btn-send"]',
              'button[aria-label="Enviar"]',
              'button[aria-label="Send"]',
              'span[data-icon="send"]',
              'span[data-icon="wds-ic-send-filled"]'
            ];
            for (const sel of sendSelectors) {
              const el = document.querySelector(sel);
              if (el) {
                const btn = el.closest('button') || el;
                btn.click();
                return true;
              }
            }
            return false;
          })
          .catch(() => false);

        if (!clicked) {
          const composer = page.locator('footer div[contenteditable="true"]').first();
          await composer.click().catch(() => {});
          await page.keyboard.press('Enter').catch(() => {});
        }

        await sleep(1100);
        const stillHasText = await page
          .evaluate(() => {
            const c =
              document.querySelector('footer div[contenteditable="true"][data-tab="10"]') ||
              document.querySelector('footer div[contenteditable="true"]');
            return c ? (c.innerText || '').trim().length > 0 : false;
          })
          .catch(() => false);

        if (stillHasText) {
          const composer = page.locator('footer div[contenteditable="true"]').first();
          await composer.click().catch(() => {});
          await page.keyboard.press('Enter').catch(() => {});
          await sleep(900);
        }

        firstSent = true;
        break;
      }

      if (probe.kind === 'composer_ready') {
        if (!composerReadySince) composerReadySince = Date.now();
        if (!probe.hasText && Date.now() - composerReadySince > 2800) {
          if (onStepProgress) onStepProgress(1, msgList.length);
          await this.typeAndSendInCurrentChat(page, firstMessage);
          firstSent = true;
          break;
        } else if (probe.hasText && Date.now() - composerReadySince > 2200) {
          if (onStepProgress) onStepProgress(1, msgList.length);
          const composer = page.locator('footer div[contenteditable="true"]').first();
          await composer.click().catch(() => {});
          await page.keyboard.press('Enter').catch(() => {});
          await sleep(1100);
          firstSent = true;
          break;
        }
      }

      await sleep(450);
    }

    if (!firstSent) {
      return { status: 'error', reason: 'Tiempo de espera agotado al abrir el chat' };
    }

    // Send follow-up messages (e.g. "Buenas tardes", "¿Cómo estás?") right in the same open chat!
    for (let mIdx = 1; mIdx < msgList.length; mIdx++) {
      if (this.stopRequested) {
        return { status: 'stopped', reason: 'Detenido por el usuario' };
      }

      // Natural human pause between consecutive bubbles in the same chat (2 to 4 seconds)
      const pauseMs =
        randomBetween(this.state.betweenMsgMinSec || 2, this.state.betweenMsgMaxSec || 4) * 1000;
      await sleep(pauseMs);

      if (this.stopRequested) {
        return { status: 'stopped', reason: 'Detenido por el usuario' };
      }

      if (onStepProgress) onStepProgress(mIdx + 1, msgList.length);
      try {
        await this.typeAndSendInCurrentChat(page, msgList[mIdx]);
      } catch (err) {
        return { status: 'error', reason: `Error enviando mensaje ${mIdx + 1}: ${err.message}` };
      }
    }

    // Final brief pause so WhatsApp flushes all sent messages before moving to the next contact
    await sleep(1000);
    return { status: 'sent', messagesSent: msgList.length };
  }

  /**
   * Sends an automated sequence of messages to a single contact on demand.
   */
  async sendSingle({ sectionId, contactId, name, phone, messages, message, accountId }) {
    if (this.isRunningCampaign) {
      throw new Error('Hay una campaña automática en curso. Pausala o detenela primero.');
    }
    if (this.isSendingSingle) {
      throw new Error('Ya se está enviando un mensaje en este momento.');
    }

    const msgList = Array.isArray(messages) && messages.length > 0 ? messages : [message];
    this.isSendingSingle = true;
    this.stopRequested = false;
    this.state.currentContact = {
      contactId,
      name,
      phone,
      stepIndex: 1,
      totalSteps: msgList.length
    };
    this.state.status = 'sending';
    this.addLog(
      `Enviando ${msgList.length > 1 ? `${msgList.length} mensajes` : 'mensaje'} a ${name} (${phone})...`
    );

    try {
      await this.ensureBrowser(accountId);
      const loggedIn = await this.waitForLogin(180000);
      if (!loggedIn) {
        throw new Error('No se inició sesión en WhatsApp Web.');
      }

      this.state.status = 'sending';
      this.emitState();

      const result = await this.sendMessagesToPhone(phone, msgList, accountId, (step, totalSteps) => {
        if (this.state.currentContact) {
          this.state.currentContact = { ...this.state.currentContact, stepIndex: step, totalSteps };
          this.emitState();
        }
      });

      if (result.status === 'sent') {
        this.addLog(`✓ Enviado a ${name} y marcado como contactado.`, 'success');
      } else if (result.status === 'invalid') {
        this.addLog(`✕ ${name} (${phone}): ${result.reason}.`, 'warn');
      } else {
        this.addLog(`! No se pudo enviar a ${name}: ${result.reason || 'error'}.`, 'error');
      }

      if (this.onContactUpdate && sectionId && contactId) {
        this.onContactUpdate(sectionId, contactId, result);
      }

      this.state.status = this.state.isConnected ? 'connected' : 'idle';
      this.state.currentContact = null;
      this.emitState();
      return result;
    } finally {
      this.isSendingSingle = false;
      this.startLoginWatcher();
    }
  }

  /**
   * Starts a batch automated outreach campaign for a list of contacts.
   */
  async startCampaign({
    sectionId,
    sectionName,
    items,
    accountId = 'principal',
    minDelaySec = 10,
    maxDelaySec = 18,
    betweenMsgMinSec = 2,
    betweenMsgMaxSec = 4
  }) {
    if (this.isRunningCampaign) {
      throw new Error('Ya hay una campaña automática ejecutándose.');
    }
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('No hay contactos válidos con teléfono para enviar.');
    }

    this.isRunningCampaign = true;
    this.stopRequested = false;
    this.pauseRequested = false;
    this.stopLoginWatcher();

    this.state = {
      ...this.state,
      status: 'launching',
      accountId: sanitizeAccountId(accountId),
      sectionId,
      sectionName: sectionName || '',
      total: items.length,
      currentIndex: 0,
      sentCount: 0,
      invalidCount: 0,
      failedCount: 0,
      currentContact: null,
      countdownSeconds: 0,
      minDelaySec: Math.max(4, parseInt(minDelaySec, 10) || 10),
      maxDelaySec: Math.max(6, parseInt(maxDelaySec, 10) || 18),
      betweenMsgMinSec: Math.max(1, parseInt(betweenMsgMinSec, 10) || 2),
      betweenMsgMaxSec: Math.max(2, parseInt(betweenMsgMaxSec, 10) || 4),
      lastError: null
    };

    const msgsPerContact = Array.isArray(items[0]?.messages) ? items[0].messages.length : 1;
    this.addLog(
      `Iniciando envío pausado en "${sectionName || 'Sección'}" (${items.length} contactos · ${msgsPerContact} ${
        msgsPerContact === 1 ? 'mensaje' : 'mensajes'
      } c/u · pausa ${this.state.minDelaySec}-${this.state.maxDelaySec}s).`
    );

    this._runCampaignLoop(sectionId, items, this.state.accountId).catch((err) => {
      this.state.status = 'error';
      this.state.lastError = err.message;
      this.isRunningCampaign = false;
      this.addLog(`Error en campaña: ${err.message}`, 'error');
    });

    return this.getState();
  }

  async _runCampaignLoop(sectionId, items, accountId) {
    try {
      await this.ensureBrowser(accountId);

      const loggedIn = await this.waitForLogin(180000);
      if (!loggedIn) {
        this.state.status = this.stopRequested ? 'stopped' : 'error';
        this.state.lastError = this.stopRequested
          ? null
          : 'Tiempo agotado esperando el escaneo del QR de WhatsApp Web.';
        this.isRunningCampaign = false;
        this.addLog(
          this.stopRequested
            ? 'Campaña detenida antes de iniciar sesión.'
            : 'No se escaneó el QR a tiempo. Campaña cancelada.',
          'warn'
        );
        return;
      }

      this.state.isConnected = true;
      this.state.status = 'sending';
      this.addLog(`WhatsApp Web conectado (${accountId}). Enviando uno por uno...`, 'success');

      for (let i = 0; i < items.length; i++) {
        while (this.pauseRequested && !this.stopRequested) {
          if (this.state.status !== 'paused') {
            this.state.status = 'paused';
            this.state.countdownSeconds = 0;
            this.emitState();
          }
          await sleep(400);
        }

        if (this.stopRequested) break;

        if (this.state.status !== 'sending') {
          this.state.status = 'sending';
        }

        const item = items[i];
        const msgList = Array.isArray(item.messages) && item.messages.length > 0
          ? item.messages
          : [item.message];

        this.state.currentIndex = i + 1;
        this.state.currentContact = {
          contactId: item.contactId,
          name: item.name,
          phone: item.phone,
          stepIndex: 1,
          totalSteps: msgList.length
        };
        this.state.countdownSeconds = 0;
        this.addLog(`[${i + 1}/${items.length}] Enviando a ${item.name} (${item.phone})...`);

        const result = await this.sendMessagesToPhone(
          item.phone,
          msgList,
          accountId,
          (step, totalSteps) => {
            if (this.state.currentContact) {
              this.state.currentContact = {
                ...this.state.currentContact,
                stepIndex: step,
                totalSteps
              };
              this.emitState();
            }
          }
        );

        if (result.status === 'stopped') {
          this.stopRequested = true;
          break;
        }

        if (result.status === 'sent') {
          this.state.sentCount += 1;
          this.addLog(
            `✓ Enviado a ${item.name} (${msgList.length} ${msgList.length === 1 ? 'msj' : 'msjs'}) · Marcado contactado.`,
            'success'
          );
        } else if (result.status === 'invalid') {
          this.state.invalidCount += 1;
          this.addLog(`✕ ${item.name}: ${result.reason}.`, 'warn');
        } else {
          this.state.failedCount += 1;
          this.addLog(`! Error con ${item.name}: ${result.reason || 'fallo de envío'}.`, 'error');
        }

        if (this.onContactUpdate && sectionId && item.contactId) {
          this.onContactUpdate(sectionId, item.contactId, result);
        }

        // Anti-ban randomized delay before moving to the next contact
        if (i < items.length - 1 && !this.stopRequested) {
          const waitSec =
            result.status === 'invalid'
              ? 3
              : randomBetween(this.state.minDelaySec, this.state.maxDelaySec);

          for (let sec = waitSec; sec > 0; sec--) {
            if (this.stopRequested) break;
            while (this.pauseRequested && !this.stopRequested) {
              if (this.state.status !== 'paused') {
                this.state.status = 'paused';
                this.emitState();
              }
              await sleep(400);
            }
            if (this.stopRequested) break;
            if (this.state.status !== 'sending') {
              this.state.status = 'sending';
            }
            this.state.countdownSeconds = sec;
            this.emitState();
            await sleep(1000);
          }
          this.state.countdownSeconds = 0;
        }
      }

      this.state.currentContact = null;
      this.state.countdownSeconds = 0;
      this.state.status = this.stopRequested ? 'stopped' : 'completed';
      this.addLog(
        this.stopRequested
          ? `Campaña detenida. Enviados: ${this.state.sentCount}, Sin WhatsApp: ${this.state.invalidCount}.`
          : `¡Listo! Enviados: ${this.state.sentCount}/${items.length} · Sin WhatsApp: ${this.state.invalidCount}.`,
        this.stopRequested ? 'warn' : 'success'
      );
    } finally {
      this.isRunningCampaign = false;
      this.pauseRequested = false;
      this.startLoginWatcher();
      this.emitState();
    }
  }

  pauseCampaign() {
    if (!this.isRunningCampaign) return this.getState();
    this.pauseRequested = true;
    this.state.status = 'paused';
    this.addLog('Campaña pausada.', 'warn');
    return this.getState();
  }

  resumeCampaign() {
    if (!this.isRunningCampaign) return this.getState();
    this.pauseRequested = false;
    this.state.status = 'sending';
    this.addLog('Campaña reanudada.', 'info');
    return this.getState();
  }

  stopCampaign() {
    if (!this.isRunningCampaign && !this.isSendingSingle) return this.getState();
    this.stopRequested = true;
    this.pauseRequested = false;
    this.addLog('Deteniendo envío automático...', 'warn');
    return this.getState();
  }
}

export const whatsappSender = new WhatsAppAutoSender();
