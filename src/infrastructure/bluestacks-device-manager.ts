import type { CompatibleRepository } from '../domain/persistence.js';
import { ProductError, failError } from '../domain/workspace.js';
import { bluestacksDisplayTitle, type BluestacksInstance } from '../shared/bluestacks.js';
import {
  classifyAbnormalScreenDetail,
  detectHomeTabBar,
  findAllTextInputNodes,
  flattenLiteNodes,
  isHomeFeedScreenText,
  isPostLoginOnboardingScreenText,
  isSolidBlueButton,
  makeCanonicalRect,
  type LiteXmlNode,
  type OcrRecognizer,
} from './bluestacks-vision.js';
import {
  disposeBlueStacksWin32Helper,
  generateTotpCode,
  type BlueStacksRunningWindow,
  type RunProcessFn,
} from './bluestacks-win32.js';
import * as idInspect from './bluestacks-device/device-identity-and-inspect.js';
import * as lifecycle from './bluestacks-device/device-instance-lifecycle.js';
import {
  sanitizeEvidenceText,
  type BluestacksEvidenceRecorder,
} from './bluestacks-device/bs-evidence-recorder.js';
import {
  type BluestacksDeviceRepo,
  type DeviceRuntimeContext,
  type RunningHdPlayerSnapshot,
  adb,
  createDeviceRuntimeContext,
  hasFbLiteInstalled,
  lockPortraitOrientation,
  probeFbLiteInstalled,
  readLiveScreenSize,
  resolveRuntimeConfig,
} from './bluestacks-device/device-runtime-and-adb.js';
import * as uiMedia from './bluestacks-device/device-ui-and-media.js';
import { abortableWait, findOcrNode } from './bluestacks-device/runner-helpers.js';
export type { BluestacksDeviceRepo };
export * from './bluestacks-device/runner-helpers.js';
async function loginAccountDetailed(
  ctx: DeviceRuntimeContext,
  instanceId: string,
  credentials: {
    account: string;
    password: string;
    totpSecret?: string;
    saveLoginInfo?: boolean;
    ifAlreadyLoggedIn?: 'skip' | 'clear-and-relogin';
  },
  signal?: AbortSignal,
  onProgress?: (status: string) => void,
): Promise<{ instance: BluestacksInstance; skippedAlreadyLoggedIn: boolean }> {
  const { inst, liveSize } = await idInspect.resolveOnlinePortraitInstance(
    ctx,
    instanceId,
    true,
    false,
    signal,
  );
  if ((await probeFbLiteInstalled(ctx, inst.serial, true, signal)) !== true)
    throw new ProductError('BLUESTACKS_MISSING_APP', '未安装 FB Lite，请先一键安装 APK', 400);
  const { serial } = inst,
    { width: sw, height: sh } = liveSize,
    existingPolicy = credentials.ifAlreadyLoggedIn ?? 'skip',
    snapAndDump = () =>
      Promise.all([
        uiMedia.screencap(ctx, serial, signal),
        uiMedia.dumpXml(ctx, serial, sw, sh, signal),
      ]),
    tapWait = async (x: number, y: number, waitMs: number) => {
      await uiMedia.tap900(ctx, serial, x, y, sw, sh, signal);
      await abortableWait(waitMs, signal);
    },
    finishLogin = async () => {
      onProgress?.('登录成功，正在读取账号身份与头像…');
      await abortableWait(1200, signal);
      const inspected = await idInspect.inspectAccount(ctx, instanceId, signal);
      if (inspected.accountState === 'verification' || inspected.accountState === 'restricted') {
        throwAbnormal(inspected.accountState, '，需人工核验');
      }
      return {
        instance: inspected,
        skippedAlreadyLoggedIn: false,
      };
    },
    xmlTextOf = (t: LiteXmlNode | null) =>
      flattenLiteNodes(t)
        .map((n) => `${n.text} ${n.contentDesc}`.trim())
        .filter(Boolean)
        .join(' '),
    probeHomeAfterAuth = async (
      stageMsg: string,
    ): Promise<
      | 'home'
      | {
          kind: 'screen';
          abnormal: 'logged-out' | 'verification' | 'restricted' | null;
          abnormalReason?: string;
          png: Buffer;
          tree: LiteXmlNode | null;
          rawText: string;
        }
    > => {
      onProgress?.(stageMsg);
      await openHomeDeepLink(3000);
      const [probePng, probeTree] = await snapAndDump();
      if (detectHomeTabBar(probeTree)) return 'home';
      const probeXmlText = xmlTextOf(probeTree);
      const probeOcrText = await ctx.ocr.recognizeBounds(
        probePng,
        makeCanonicalRect(0, 0, 900, 1600),
      );
      const probeRawText = `${probeXmlText} ${probeOcrText}`.trim();
      if (isHomeFeedScreenText(probeRawText)) return 'home';
      const probeDetail = classifyAbnormalScreenDetail(probeRawText);
      return {
        kind: 'screen',
        abnormal: probeDetail?.state ?? null,
        ...(probeDetail ? { abnormalReason: probeDetail.reason } : {}),
        png: probePng,
        tree: probeTree,
        rawText: probeRawText,
      };
    },
    captureNonInputAbnormalEvidence = async (
      stage: 'account-checkpoint' | 'account-restricted' | 'post-auth-timeout',
      reason: string,
      shot: Buffer,
      xml: LiteXmlNode | null,
      ocrText: string,
    ) => {
      if (!ctx.evidenceRecorder || findAllTextInputNodes(xml).length > 0) return;
      await ctx.evidenceRecorder
        .capture({
          instanceId: inst.id,
          instanceName: bluestacksDisplayTitle(inst),
          fbLiteVersion: inst.fbLiteVersion ?? null,
          stage,
          reason,
          png: shot,
          xml,
          ocrSummary: ocrText,
          sensitive: false,
        })
        .catch(() => null);
    },
    saveState = (state: 'logged-out' | 'verification' | 'restricted', detailReason?: string) =>
      idInspect.saveInstanceAccountState(
        ctx,
        inst.id,
        liveSize,
        state,
        true,
        undefined,
        undefined,
        detailReason,
      ),
    tapFirstBlue = async (pngBuf: Buffer, nodes: LiteXmlNode[], waitMs: number) => {
      for (const n of nodes)
        if (await isSolidBlueButton(pngBuf, n.bounds)) {
          await tapWait(n.bounds.cx, n.bounds.cy, waitMs);
          return true;
        }
      return false;
    },
    throwAbnormal = (kind: 'verification' | 'restricted', suffix = ''): never => {
      failError(
        kind === 'restricted' ? 'BLUESTACKS_ACCOUNT_RESTRICTED' : 'BLUESTACKS_ACCOUNT_CHECKPOINT',
        (kind === 'restricted'
          ? '账号已被 Facebook 停用或封禁'
          : '账号触发 Facebook 安全验证 (Checkpoint)') + suffix,
        409,
      );
    },
    launchFbLiteFresh = async (clearData: boolean) => {
      await adb(
        ctx,
        serial,
        ['shell', 'am', 'force-stop', 'com.facebook.lite'],
        6000,
        signal,
      ).catch(() => null);
      if (clearData) {
        onProgress?.('正在清除旧 FB Lite 会话准备换号登录…');
        await adb(ctx, serial, ['shell', 'pm', 'clear', 'com.facebook.lite'], 8000, signal).catch(
          () => null,
        );
        await uiMedia.grantFbLiteMediaPerms(ctx, serial, signal);
      }
      await abortableWait(500, signal);
      await uiMedia.launchFbLitePackage(ctx, serial, signal);
      await abortableWait(4500, signal);
    },
    clickCands = (t: LiteXmlNode | null, minW: number, minY = 0, minH = 38, maxH = 150) =>
      flattenLiteNodes(t)
        .filter(
          (n) =>
            n.clickable &&
            n.bounds.w >= minW &&
            n.bounds.y1 >= minY &&
            n.bounds.h >= minH &&
            n.bounds.h <= maxH,
        )
        .sort((a, b) => a.bounds.y1 - b.bounds.y1),
    openHomeDeepLink = async (waitMs = 2500) => {
      await uiMedia
        .openDeepLink(ctx, serial, 'https://www.facebook.com/', sw, sh, signal)
        .catch(() => null);
      await abortableWait(waitMs, signal);
    };
  onProgress?.('正在启动 FB Lite 进入登录界面…');
  await launchFbLiteFresh(false);
  let credSubmitted = false,
    clearedExisting = false,
    totpAttempts = 0,
    saveInfoAttempts = 0,
    lastOnboardingFp = '',
    sameOnboardingScreenCount = 0,
    totalOnboardingTaps = 0,
    genericSkipAttempts = 0,
    lastSkipTapKey = '',
    sameSkipTapCount = 0,
    checkpointVerifyAttempts = 0,
    restrictedVerifyAttempts = 0,
    postLoginIdleSteps = 0,
    postSubmitLoginFormSteps = 0,
    lastStageNote = 'init';
  const PLACEHOLDER_INPUT_RE = /^(?:手机号或邮箱|邮箱|密码|password|mobile\s*number|email)/i;
  for (let step = 0; step < 26; step++) {
    if (signal?.aborted) throw new Error('TASK_STOPPED');
    const [png, tree] = await snapAndDump();
    if (detectHomeTabBar(tree)) {
      lastStageNote = 'home_tab_detected';
      if (!credSubmitted) {
        if (existingPolicy === 'clear-and-relogin' && !clearedExisting) {
          clearedExisting = true;
          lastStageNote = 'clear_old_session';
          await launchFbLiteFresh(true);
          continue;
        }
        onProgress?.('检测到该实例已登录账号，按策略跳过并同步身份…');
        const existingInst = await idInspect.inspectAccount(ctx, instanceId, signal);
        if (existingInst.accountState === 'logged-in')
          return { instance: existingInst, skippedAlreadyLoggedIn: true };
        if (
          existingInst.accountState === 'verification' ||
          existingInst.accountState === 'restricted'
        )
          throwAbnormal(existingInst.accountState, '（如需换号请选择“覆盖重登”）');
      } else return finishLogin();
    }
    const inputs = findAllTextInputNodes(tree);
    if (inputs.length >= 2 && !credSubmitted) {
      lastStageNote = 'filling_credentials';
      onProgress?.('正在输入账号与密码…');
      const [emailInput, passInput] = inputs;
      if (emailInput && passInput) {
        const emailRawText = `${emailInput.text} ${emailInput.contentDesc}`.trim();
        if (emailRawText && !PLACEHOLDER_INPUT_RE.test(emailRawText)) {
          await uiMedia.clearFocusedInput(
            ctx,
            serial,
            emailInput.bounds.cx,
            emailInput.bounds.cy,
            sw,
            sh,
            signal,
          );
        }
        await uiMedia.pasteIntoFocused(
          ctx,
          serial,
          emailInput.bounds.cx,
          emailInput.bounds.cy,
          credentials.account,
          sw,
          sh,
          signal,
        );
        const passRawText = `${passInput.text} ${passInput.contentDesc}`.trim();
        if (passRawText && !PLACEHOLDER_INPUT_RE.test(passRawText)) {
          await uiMedia.clearFocusedInput(
            ctx,
            serial,
            passInput.bounds.cx,
            passInput.bounds.cy,
            sw,
            sh,
            signal,
          );
        }
        await uiMedia.pasteIntoFocused(
          ctx,
          serial,
          passInput.bounds.cx,
          passInput.bounds.cy,
          credentials.password,
          sw,
          sh,
          signal,
        );
        credSubmitted = true;
        lastStageNote = 'submitting_credentials';
        onProgress?.('正在提交登录请求…');
        let [filledPng, filledTree] = await snapAndDump();
        let btnCands = clickCands(filledTree, 320, passInput.bounds.y2 + 1, 34, 140);
        const loginLabelRe = /^(?:登录|登錄|login)$/i;
        let loginBtnMatch = await findOcrNode(ctx.ocr, filledPng, btnCands, loginLabelRe);
        if (!loginBtnMatch && !(await tapFirstBlue(filledPng, btnCands, 7000))) {
          await uiMedia.keyevent(ctx, serial, 4, signal).catch(() => null);
          await abortableWait(700, signal);
          [filledPng, filledTree] = await snapAndDump();
          btnCands = clickCands(filledTree, 320, passInput.bounds.y2 + 1, 34, 140);
          loginBtnMatch = await findOcrNode(ctx.ocr, filledPng, btnCands, loginLabelRe);
          if (loginBtnMatch) {
            await tapWait(loginBtnMatch.node.bounds.cx, loginBtnMatch.node.bounds.cy, 7000);
          } else if (!(await tapFirstBlue(filledPng, btnCands, 7000))) {
            await tapWait(450, passInput.bounds.y2 + 68, 7000);
          }
        } else if (loginBtnMatch) {
          await tapWait(loginBtnMatch.node.bounds.cx, loginBtnMatch.node.bounds.cy, 7000);
        }
        continue;
      }
    }
    const xmlText = xmlTextOf(tree);
    const ocrFullText = await ctx.ocr.recognizeBounds(png, makeCanonicalRect(0, 0, 900, 1600)),
      rawFullText = `${xmlText} ${ocrFullText}`.trim(),
      compact = rawFullText.replace(/\s+/g, '');
    lastStageNote = `${credSubmitted ? 'post_submit' : 'pre_submit'}_in${inputs.length}_totp${totpAttempts}`;
    if (credSubmitted && inputs.length >= 2) {
      postSubmitLoginFormSteps++;
      if (postSubmitLoginFormSteps >= 3) {
        await saveState('logged-out');
        throw new ProductError(
          'BLUESTACKS_LOGIN_REJECTED',
          '提交后仍停留在登录页，请核对账号、密码或网络环境',
          400,
        );
      }
    } else {
      postSubmitLoginFormSteps = 0;
    }
    if (credSubmitted && inputs.length === 0 && isHomeFeedScreenText(rawFullText)) {
      return finishLogin();
    }
    if (!credSubmitted && inputs.length < 2) {
      const preBtns = flattenLiteNodes(tree)
          .filter((n) => n.clickable && n.bounds.w >= 90 && n.bounds.h >= 28 && n.bounds.h <= 150)
          .sort((a, b) => b.bounds.y1 - a.bounds.y1),
        preFlows: Array<[RegExp, RegExp, string, number]> = [
          [
            /登录其他账|使用其他账|logintoanotheraccount|useanotheraccount/i,
            /登录其他账|使用其他账|logintoanotheraccount|useanotheraccount/i,
            '正在切换至账密登录表单…',
            2600,
          ],
          [
            /允许facebooklite|allowfacebooklite|拨打和管理电话|访问您的通讯录|allownotifications|发送通知/i,
            /^拒绝$|^不允许$|^deny$|^don'tallow$|^允许$|^allow$/i,
            '正在处理系统权限弹窗…',
            2200,
          ],
          [
            /选择语言|chooseyourlanguage|试用中文|接受所有cookie|acceptallcookies/i,
            /中文\(简体\)|中文（简体）|继续|continue|接受|accept/i,
            '正在确认启动引导页…',
            2600,
          ],
        ];
      let handledPre = false;
      for (const [screenRe, btnRe, msg, waitMs] of preFlows) {
        if (!screenRe.test(compact)) continue;
        const m = await findOcrNode(ctx.ocr, png, preBtns, btnRe);
        if (m) {
          onProgress?.(msg);
          await tapWait(m.node.bounds.cx, m.node.bounds.cy, waitMs);
          handledPre = true;
        }
        break;
      }
      if (handledPre) continue;
    }
    if (
      /登录信息有误|登入資訊有誤|账号或密码无效|帐号或密码无效|账号或密码有误|帐号或密码有误|账号无效|帐号无效|密码无效|密码有误|密码不正确|您输入的密码有误|incorrectpassword|wrongpassword|wrongcredentials|invalidcredentials|invalidusername|thepasswordyouenteredisincorrect|找不到你?的账[户号]|couldn'tfindyouraccount|can'tfindaccount|noaccountfound|invalidusernameorpassword|incorrectemail|incorrectphonenumber/i.test(
        compact,
      )
    ) {
      await saveState('logged-out');
      throw new ProductError('BLUESTACKS_LOGIN_WRONG_CREDENTIALS', '账号或密码有误，登录失败', 400);
    }
    if (/toomanyloginattempts|尝试次数过多|登录尝试过于频繁|tryagainlater/i.test(compact)) {
      await saveState('logged-out');
      throw new ProductError(
        'BLUESTACKS_LOGIN_RATE_LIMITED',
        '登录尝试次数过多或触发频率限制，请稍后再试',
        429,
      );
    }
    if (
      /nointernetconnection|networkerror|unabletoconnect|无网络连接|网络连接失败|无法连接网络/i.test(
        compact,
      )
    ) {
      throw new ProductError(
        'BLUESTACKS_NETWORK_ERROR',
        '模拟器网络异常或无法连接 Facebook，请检查网络设置',
        503,
      );
    }
    const abnormalDetail = classifyAbnormalScreenDetail(rawFullText);
    const abnormal = abnormalDetail?.state ?? null;
    const is2faMethodScreen =
      inputs.length === 0 &&
      /试试其他方式|尝试其他方式|尝试另一种方式|tryanotherway|使用其他方式|选择身份验证方式|选择验证方式|选择确认.*方式|waitingforapproval|前往你的.*验证应用|查看通知|检查通知|checkyournotifications|待批准|身份验证应用|身份验证器|authenticationapp/i.test(
        compact,
      );
    const is2faCodeScreen =
      inputs.length === 1 &&
      /验证|code|authenticator|双重|two-factor|安全码|6位数|验证码|登录代码|登录码|身份验证/i.test(
        compact,
      );
    if (is2faMethodScreen) {
      const btns = clickCands(tree, 110, 160, 26, 260),
        authApp = await findOcrNode(
          ctx.ocr,
          png,
          btns,
          /身份验证器|身份验证应用|authenticationapp|验证码生成器|验证码应用/i,
        );
      if (authApp) {
        lastStageNote = '2fa_select_auth_app';
        onProgress?.('正在选择身份验证器 (2FA)…');
        await tapWait(authApp.node.bounds.cx, authApp.node.bounds.cy, 1600);
        const [selPng, selTree] = await snapAndDump();
        await tapFirstBlue(selPng, clickCands(selTree, 320, 0, 38, 130), 5000);
        continue;
      }
      const otherWay = await findOcrNode(
        ctx.ocr,
        png,
        btns,
        /试试其他方式|尝试其他方式|尝试另一种方式|tryanotherway|使用其他方式/i,
      );
      if (otherWay) {
        lastStageNote = '2fa_try_another_way';
        onProgress?.('正在切换为验证器验证码方式…');
        await tapWait(otherWay.node.bounds.cx, otherWay.node.bounds.cy, 4200);
        continue;
      }
    }
    if (
      /验证码无效|验证码不正确|invalidcode|codeyoudidn'tenter|doesn'tmatch|incorrectcode/i.test(
        compact,
      )
    ) {
      if (totpAttempts >= 2)
        failError(
          'BLUESTACKS_2FA_FAILED',
          '2FA 动态验证码校验未通过，请确认 2FA 密钥正确且系统时间准确',
          400,
        );
      const okBtn = await findOcrNode(
        ctx.ocr,
        png,
        clickCands(tree, 100, 400, 30, 140),
        /^确定$|^好$|^重试$|^ok$|^tryagain$/i,
      );
      if (okBtn) {
        await tapWait(okBtn.node.bounds.cx, okBtn.node.bounds.cy, 1500);
        continue;
      }
    }
    if (is2faCodeScreen) {
      if (!credentials.totpSecret?.trim())
        failError(
          'BLUESTACKS_2FA_SECRET_REQUIRED',
          '该账号已开启双重验证 (2FA)，请提供 2FA Base32 密钥',
          400,
        );
      if (totpAttempts >= 2)
        failError(
          'BLUESTACKS_2FA_FAILED',
          '2FA 动态验证码校验未通过，请确认 2FA 密钥正确且系统时间准确',
          400,
        );
      const codeInput = inputs[0];
      if (codeInput) {
        lastStageNote = '2fa_enter_code';
        const secRem = 30 - (Math.floor(Date.now() / 1000) % 30);
        if (totpAttempts > 0 || secRem <= 5) await abortableWait((secRem + 1) * 1000, signal);
        totpAttempts++;
        onProgress?.(`正在填入 2FA 动态验证码 (第 ${totpAttempts} 次)…`);
        await uiMedia.clearFocusedInput(
          ctx,
          serial,
          codeInput.bounds.cx,
          codeInput.bounds.cy,
          sw,
          sh,
          signal,
        );
        await uiMedia.typeAsciiAt900(
          ctx,
          serial,
          codeInput.bounds.cx,
          codeInput.bounds.cy,
          generateTotpCode(credentials.totpSecret),
          sw,
          sh,
          signal,
        );
        let [afterPng, afterTree] = await snapAndDump();
        const trySubmit2fa = async (curPng: Buffer, curTree: LiteXmlNode | null) => {
          const blueCands = clickCands(curTree, 320, codeInput.bounds.y2 + 1, 38, 130);
          const submitMatch = await findOcrNode(
            ctx.ocr,
            curPng,
            blueCands,
            /^(?:继续|提交|确认|确定|下一步|continue|submit|next|ok)$/i,
          );
          if (submitMatch) {
            await tapWait(submitMatch.node.bounds.cx, submitMatch.node.bounds.cy, 6500);
            return true;
          }
          return await tapFirstBlue(curPng, blueCands, 6500);
        };
        if (!(await trySubmit2fa(afterPng, afterTree))) {
          await uiMedia.keyevent(ctx, serial, 4, signal).catch(() => null);
          await abortableWait(700, signal);
          [afterPng, afterTree] = await snapAndDump();
          if (!(await trySubmit2fa(afterPng, afterTree))) {
            await uiMedia.keyevent(ctx, serial, 66, signal);
            await abortableWait(6500, signal);
          }
        }
        continue;
      }
    }
    if (credSubmitted) {
      if (
        /信任此设备|信任这台设备|记住此设备|始终确认这是|trustthisdevice|alwaysconfirm|savebrowser|recognizethisdevice/i.test(
          compact,
        )
      ) {
        const trustCands = clickCands(tree, 140, 260, 32, 160);
        const trustBtn = await findOcrNode(
          ctx.ocr,
          png,
          trustCands,
          /^信任$|^信任此设备$|^信任这台设备$|^继续$|^确定$|^trust$|^trustthisdevice$|^continue$|^ok$/i,
        );
        lastStageNote = '2fa_trust_device';
        onProgress?.('正在确认「信任此设备」…');
        if (trustBtn) {
          await tapWait(trustBtn.node.bounds.cx, trustBtn.node.bounds.cy, 4000);
          continue;
        }
        if (await tapFirstBlue(png, trustCands, 4000)) continue;
      }
      if (/设置语言|试用中文|try中文/i.test(compact)) {
        const blueBtns = clickCands(tree, 320, 1000, 40, 999);
        onProgress?.('正在确认语言设置…');
        if (await tapFirstBlue(png, blueBtns, 4000)) continue;
      }
      if (/保存登录信息|储存登录信息|儲存登入資訊|savelogininfo|saveyourlogininfo/i.test(compact)) {
        saveInfoAttempts++;
        lastStageNote = 'post_save_login_info';
        onProgress?.('正在处理「保存登录信息」提示…');
        if (saveInfoAttempts >= 3) {
          await uiMedia.keyevent(ctx, serial, 4, signal).catch(() => null);
          await abortableWait(1200, signal);
          await openHomeDeepLink(2500);
          continue;
        }
        const saveCands = clickCands(tree, 120, 800, 34, 140),
          wantSave = credentials.saveLoginInfo !== false,
          saveMatch = await findOcrNode(
            ctx.ocr,
            png,
            saveCands,
            wantSave ? /^保存$|^save$|^确定$|^ok$/i : /^以后再说$|^notnow$|^跳过$|^skip$|^暂不$/i,
          );
        if (saveMatch) await tapWait(saveMatch.node.bounds.cx, saveMatch.node.bounds.cy, 3500);
        else {
          let blueBandY: number | null = null;
          for (let y = 960; y <= 1480; y += 28)
            if (await isSolidBlueButton(png, makeCanonicalRect(80, y, 820, y + 48))) {
              blueBandY = y + 24;
              break;
            }
          await tapWait(
            blueBandY !== null ? 450 : wantSave ? 670 : 230,
            blueBandY !== null ? (wantSave ? blueBandY : Math.min(1560, blueBandY + 100)) : 1565,
            3500,
          );
        }
        continue;
      }
      if (isPostLoginOnboardingScreenText(compact)) {
        const fp = compact.replace(/\d+/g, '').slice(0, 64);
        sameOnboardingScreenCount = fp === lastOnboardingFp ? sameOnboardingScreenCount + 1 : 1;
        lastOnboardingFp = fp;
        totalOnboardingTaps++;
        if (sameOnboardingScreenCount === 1) postLoginIdleSteps = 0;
        lastStageNote = 'post_onboarding_prompt';
        if (sameOnboardingScreenCount >= 3 || totalOnboardingTaps >= 10) {
          onProgress?.('引导页多次未跳过，正在直跳 FB Lite 首页…');
          await uiMedia.keyevent(ctx, serial, 4, signal).catch(() => null);
          await abortableWait(700, signal);
          await openHomeDeepLink(2800);
          continue;
        }
        onProgress?.('正在跳过新装/登录后引导页…');
        const skipRe =
          /^跳过$|^以后再说$|^暂不$|^不用了$|^拒绝$|^不允许$|^skip$|^notnow$|^don'tallow$|^deny$/i;
        const findAndTapOnboardingSkip = async (curPng: Buffer, curTree: LiteXmlNode | null) => {
          const skipBtns = flattenLiteNodes(curTree).filter(
            (n) => n.clickable && n.bounds.h >= 20 && n.bounds.h <= 140,
          );
          const sb = await findOcrNode(ctx.ocr, curPng, skipBtns, skipRe);
          if (!sb) return false;
          await tapWait(sb.node.bounds.cx, sb.node.bounds.cy, 3000);
          return true;
        };
        if (await findAndTapOnboardingSkip(png, tree)) continue;
        if (inputs.length >= 1) {
          await uiMedia.keyevent(ctx, serial, 4, signal).catch(() => null);
          await abortableWait(700, signal);
          const [dismissedPng, dismissedTree] = await snapAndDump();
          if (await findAndTapOnboardingSkip(dismissedPng, dismissedTree)) continue;
          await openHomeDeepLink(2800);
          continue;
        }
        await tapWait(450, 1585, 2500);
        const [fPng, fTree] = await snapAndDump();
        if (detectHomeTabBar(fTree)) continue;
        const bottomSkip = flattenLiteNodes(fTree).filter(
            (n) => n.clickable && n.bounds.y1 >= 1300 && n.bounds.h >= 20 && n.bounds.h <= 120,
          ),
          bsm = await findOcrNode(
            ctx.ocr,
            fPng,
            bottomSkip,
            /跳过|skip|下一步|next|以后再说|notnow/i,
          );
        if (bsm) await tapWait(bsm.node.bounds.cx, bsm.node.bounds.cy, 3000);
        continue;
      }
    }
    if (abnormal === 'restricted') {
      let restrictedReason = abnormalDetail?.reason;
      if (!credSubmitted && existingPolicy === 'clear-and-relogin' && !clearedExisting) {
        clearedExisting = true;
        await launchFbLiteFresh(true);
        continue;
      }
      if (credSubmitted && restrictedVerifyAttempts === 0) {
        restrictedVerifyAttempts++;
        lastStageNote = 'verify_restricted_home';
        const probe = await probeHomeAfterAuth('正在复核账号状态…');
        if (probe === 'home') return finishLogin();
        if (probe.abnormal !== 'restricted') continue;
        restrictedReason = probe.abnormalReason ?? restrictedReason;
        await captureNonInputAbnormalEvidence(
          'account-restricted',
          '登录后复核仍显示账号停用/受限',
          probe.png,
          probe.tree,
          probe.rawText,
        );
      } else {
        await captureNonInputAbnormalEvidence(
          'account-restricted',
          '检测到账号停用/受限界面',
          png,
          tree,
          rawFullText,
        );
      }
      await saveState('restricted', restrictedReason);
      throwAbnormal('restricted', '');
    }
    if (
      abnormal === 'verification' &&
      !is2faMethodScreen &&
      (!is2faCodeScreen || totpAttempts >= 2 || !credentials.totpSecret?.trim())
    ) {
      let verifyReason = abnormalDetail?.reason;
      if (!credSubmitted && existingPolicy === 'clear-and-relogin' && !clearedExisting) {
        clearedExisting = true;
        await launchFbLiteFresh(true);
        continue;
      }
      if (credSubmitted && checkpointVerifyAttempts < 2) {
        checkpointVerifyAttempts++;
        lastStageNote = `verify_checkpoint_${checkpointVerifyAttempts}`;
        if (checkpointVerifyAttempts === 1) {
          const safeBtns = flattenLiteNodes(tree).filter(
            (n) => n.clickable && n.bounds.w >= 55 && n.bounds.h >= 22 && n.bounds.h <= 160,
          );
          const safeMatch = await findOcrNode(
            ctx.ocr,
            png,
            safeBtns,
            /^跳过$|^skip$|^以后再说$|^notnow$|^暂不$|^不用了$|^信任$|^信任此设备$|^信任这台设备$|^trust$|^trustthisdevice$|^保存$|^save$/i,
          );
          if (safeMatch) {
            onProgress?.('正在尝试跳过登录后安全提示…');
            await tapWait(safeMatch.node.bounds.cx, safeMatch.node.bounds.cy, 3500);
            continue;
          }
          await abortableWait(1200, signal);
        }
        const probe = await probeHomeAfterAuth('正在核验登录态与首页状态…');
        if (probe === 'home') return finishLogin();
        if (probe.abnormal !== 'verification') continue;
        verifyReason = probe.abnormalReason ?? verifyReason;
        if (checkpointVerifyAttempts < 2) continue;
        await captureNonInputAbnormalEvidence(
          'account-checkpoint',
          '登录后直跳首页仍停留在安全验证 (Checkpoint)',
          probe.png,
          probe.tree,
          probe.rawText,
        );
      } else {
        await captureNonInputAbnormalEvidence(
          'account-checkpoint',
          '检测到安全验证 (Checkpoint) 页面',
          png,
          tree,
          rawFullText,
        );
      }
      await saveState('verification', verifyReason);
      throwAbnormal('verification', '，需人工核验');
    }
    if (credSubmitted) {
      const allBtns = flattenLiteNodes(tree).filter(
          (n) => n.clickable && n.bounds.w >= 55 && n.bounds.h >= 22 && n.bounds.h <= 150,
        ),
        scored: Array<{ prio: number; y: number; node: LiteXmlNode; label: string }> = [];
      for (const b of allBtns) {
        const t = (await ctx.ocr.recognizeBounds(png, b.bounds)).replace(/\s+/g, '');
        if (/^跳过$|^skip$|^以后再说$|^notnow$|^不用了$|^拒绝$|^不允许$|^don'tallow$/i.test(t))
          scored.push({ prio: 1, y: b.bounds.y1, node: b, label: t });
        else if (/^保存$|^save$|^确定$|^ok$|^允许$|^allow$|^完成$|^done$/i.test(t))
          scored.push({ prio: 2, y: b.bounds.y1, node: b, label: t });
      }
      scored.sort((a, b) => a.prio - b.prio || b.y - a.y);
      if (scored[0]) {
        const top = scored[0];
        const screenFp = compact.replace(/\d+/g, '').slice(0, 48);
        const tapKey = `${top.label}@${top.node.bounds.cx},${top.node.bounds.cy}|${screenFp}`;
        sameSkipTapCount = tapKey === lastSkipTapKey ? sameSkipTapCount + 1 : 1;
        lastSkipTapKey = tapKey;
        genericSkipAttempts++;
        if (sameSkipTapCount >= 2 || genericSkipAttempts >= 8) {
          sameSkipTapCount = 0;
          lastSkipTapKey = '';
          postLoginIdleSteps = 0;
          if (inputs.length >= 1) {
            await uiMedia.keyevent(ctx, serial, 4, signal).catch(() => null);
            await abortableWait(700, signal);
          }
          onProgress?.('正在跳转进入 FB Lite 首页…');
          await openHomeDeepLink(2800);
          continue;
        }
        postLoginIdleSteps = 0;
        onProgress?.(`正在跳过引导提示 (${top.label})…`);
        await tapWait(top.node.bounds.cx, top.node.bounds.cy, 3500);
        continue;
      }
      postLoginIdleSteps++;
      if (
        inputs.length <= 1 &&
        !is2faCodeScreen &&
        (postLoginIdleSteps === 2 || postLoginIdleSteps === 4 || postLoginIdleSteps === 6)
      ) {
        if (inputs.length === 1) {
          await uiMedia.keyevent(ctx, serial, 4, signal).catch(() => null);
          await abortableWait(600, signal);
        }
        onProgress?.('正在跳转进入 FB Lite 首页…');
        await openHomeDeepLink(2800);
        continue;
      }
    }
    await abortableWait(3000, signal);
  }
  if (credSubmitted) {
    await uiMedia.keyevent(ctx, serial, 4, signal).catch(() => null);
    await abortableWait(500, signal);
    const finalProbe = await probeHomeAfterAuth('超时前最终复核是否已登录首页…');
    if (finalProbe === 'home') return finishLogin();
    await captureNonInputAbnormalEvidence(
      'post-auth-timeout',
      `自动登录超时（阶段：${lastStageNote}）`,
      finalProbe.png,
      finalProbe.tree,
      finalProbe.rawText,
    );
  }
  const safeStage = sanitizeEvidenceText(lastStageNote).slice(0, 60);
  failError(
    'BLUESTACKS_LOGIN_TIMEOUT',
    `自动登录流程超时（阶段：${safeStage}），未能进入 FB Lite 首页（请点击“显示窗口”查看模拟器当前界面）`,
    504,
  );
}
async function ensureReadyAndLoggedIn(
  ctx: DeviceRuntimeContext,
  instanceId: string,
  signal?: AbortSignal,
): Promise<BluestacksInstance> {
  const assertState = (state: string) => {
    if (state === 'restricted') throw new Error('跳过：账号已受限/停用');
    if (state === 'verification') throw new Error('跳过：账号需安全验证 (Checkpoint)');
  };
  let synced: BluestacksInstance;
  try {
    synced = await idInspect.syncCurrentIdentityIfNeeded(ctx, instanceId, signal, {
      openHomeIfNeeded: false,
      verifyMenuName: true,
      menuCheckMaxAgeMs: 600_000,
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'FB Lite 未登录账号') {
      throw new Error('跳过：FB Lite 未登录账号');
    }
    throw err;
  }
  assertState(synced.accountState);
  if (synced.accountState !== 'logged-in') throw new Error('跳过：FB Lite 未登录账号');
  return synced;
}
export class BluestacksDeviceManager {
  private readonly ctx: DeviceRuntimeContext;
  constructor(
    repo: CompatibleRepository<BluestacksDeviceRepo>,
    ocr: OcrRecognizer,
    evidenceRecorder?: BluestacksEvidenceRecorder,
    runtimeOverrides?: {
      runProc?: RunProcessFn;
      adbPath?: string;
      queryRunningWindows?: () => Promise<BlueStacksRunningWindow[]>;
      readRunningHdPlayer?: () => Promise<RunningHdPlayerSnapshot>;
      isTcpPortOpen?: (port: number, timeoutMs?: number) => Promise<boolean>;
    },
  ) {
    this.ctx = createDeviceRuntimeContext(repo, ocr, { evidenceRecorder, ...runtimeOverrides });
  }
  getEvidenceRecorder = (): BluestacksEvidenceRecorder | undefined => this.ctx.evidenceRecorder;
  private bind =
    <A extends unknown[], R>(fn: (ctx: DeviceRuntimeContext, ...args: A) => R) =>
    (...args: A): R =>
      fn(this.ctx, ...args);
  getOnlineKeys = (): ReadonlySet<string> => this.ctx.onlineInstanceKeys;
  resolveRuntimeConfig = () => resolveRuntimeConfig(this.ctx);
  adb = this.bind(adb);
  probeFbLiteInstalled = this.bind(probeFbLiteInstalled);
  hasFbLiteInstalled = this.bind(hasFbLiteInstalled);
  readLiveScreenSize = this.bind(readLiveScreenSize);
  lockPortraitOrientation = this.bind(lockPortraitOrientation);
  discoverInstances = () => lifecycle.discoverInstances(this.ctx);
  launchInstance = this.bind(lifecycle.launchInstance);
  closeInstance = this.bind(lifecycle.closeInstance);
  showInstance = this.bind(lifecycle.showInstance);
  arrangeWindows = this.bind(lifecycle.arrangeWindows);
  installFbLiteApk = this.bind(lifecycle.installFbLiteApk);
  screencap = this.bind(uiMedia.screencap);
  dumpXml = this.bind(uiMedia.dumpXml);
  tap900 = this.bind(uiMedia.tap900);
  swipe900 = this.bind(uiMedia.swipe900);
  keyevent = this.bind(uiMedia.keyevent);
  setMediaSoundEnabled = this.bind(uiMedia.setMediaSoundEnabled);
  setInstanceSoundEnabled = this.bind(uiMedia.setInstanceSoundEnabled);
  openDeepLink = this.bind(uiMedia.openDeepLink);
  typeAsciiAt900 = this.bind(uiMedia.typeAsciiAt900);
  pasteIntoFocused = this.bind(uiMedia.pasteIntoFocused);
  pruneOldPushedMedia = this.bind(uiMedia.pruneOldPushedMedia);
  pushMediaToGallery = this.bind(uiMedia.pushMediaToGallery);
  cleanupPushedMedia = this.bind(uiMedia.cleanupPushedMedia);
  copyLinkFromMoreMenu = this.bind(uiMedia.copyLinkFromMoreMenu);
  isLoginOrLoggedOutXml = (root: LiteXmlNode | null) => uiMedia.isLoginOrLoggedOutXml(root);
  detectAbnormalScreen = this.bind(uiMedia.detectAbnormalScreen);
  detectAbnormalScreenDetail = this.bind(uiMedia.detectAbnormalScreenDetail);
  reportAbnormalAccountState = this.bind(idInspect.reportAbnormalAccountState);
  inspectAccount = this.bind(idInspect.inspectAccount);
  syncCurrentIdentityIfNeeded = this.bind(idInspect.syncCurrentIdentityIfNeeded);
  recordObservedNumericAccountId = this.bind(idInspect.recordObservedNumericAccountId);
  openOwnProfileTimeline = this.bind(idInspect.openOwnProfileTimeline);
  switchIdentity = this.bind(idInspect.switchIdentity);
  loginAccountDetailed = this.bind(loginAccountDetailed);
  ensureReadyAndLoggedIn = this.bind(ensureReadyAndLoggedIn);
  dispose = (): void => {
    disposeBlueStacksWin32Helper();
  };
}
