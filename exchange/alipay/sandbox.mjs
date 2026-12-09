// Alipay Open Platform Sandbox & standard OpenAPI adapter built on alipay-sdk@4.14.0.
import { AlipaySdk } from "alipay-sdk";
import { toSdkConfig } from "./config.mjs";

export function parseNotifyParams(rawParams) {
  if (!rawParams) return {};
  if (typeof rawParams === "string") {
    const trimmed = rawParams.trim();
    if (!trimmed) return {};
    if (trimmed.startsWith("{")) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return {};
      }
    }
    return Object.fromEntries(new URLSearchParams(trimmed));
  }
  if (rawParams instanceof URLSearchParams) {
    return Object.fromEntries(rawParams);
  }
  if (typeof rawParams === "object") {
    return { ...rawParams };
  }
  return {};
}

export function createSandboxClient(sandboxConfig, { sdk = null } = {}) {
  let cachedSdk = sdk;

  function getSdk() {
    if (cachedSdk) return cachedSdk;
    if (!sandboxConfig?.appId || !sandboxConfig?.privateKey) {
      throw new Error("支付宝沙箱未配置（缺少 ALIPAY_APP_ID / ALIPAY_PRIVATE_KEY） / Alipay Sandbox is not configured");
    }
    cachedSdk = new AlipaySdk(toSdkConfig(sandboxConfig));
    return cachedSdk;
  }

  return {
    get configured() {
      return Boolean(cachedSdk || (sandboxConfig?.appId && sandboxConfig?.privateKey && (sandboxConfig?.alipayPublicKey || sandboxConfig?.certConfigured)));
    },

    async precreate({ outTradeNo, amountYuan, subject, notifyUrl, timeoutExpress = "15m" }) {
      const client = getSdk();
      const effectiveNotify = notifyUrl ?? sandboxConfig.notifyUrl;
      const params = {
        ...(effectiveNotify ? { notifyUrl: effectiveNotify } : {}),
        bizContent: {
          outTradeNo,
          totalAmount: amountYuan,
          subject,
          timeoutExpress,
        },
      };
      const res = await client.exec("alipay.trade.precreate", params, { validateSign: true });
      if (res?.code !== "10000" || !res?.qrCode) {
        const detail = [res?.subCode || res?.code, res?.subMsg || res?.msg].filter(Boolean).join(": ");
        throw new Error(`支付宝当面付下单失败（${detail || "unknown"}） / Alipay precreate failed (${detail || "unknown"})`);
      }
      return {
        ok: true,
        outTradeNo: res.outTradeNo ?? outTradeNo,
        qrCode: res.qrCode,
        raw: res,
      };
    },

    pagePayUrl({ outTradeNo, amountYuan, subject, returnUrl, notifyUrl, method = "GET" }) {
      const client = getSdk();
      const effectiveReturn = returnUrl ?? sandboxConfig.returnUrl;
      const effectiveNotify = notifyUrl ?? sandboxConfig.notifyUrl;
      const params = {
        ...(effectiveNotify ? { notifyUrl: effectiveNotify } : {}),
        ...(effectiveReturn ? { returnUrl: effectiveReturn } : {}),
        bizContent: {
          outTradeNo,
          productCode: "FAST_INSTANT_TRADE_PAY",
          totalAmount: amountYuan,
          subject,
        },
      };
      return client.pageExecute("alipay.trade.page.pay", method, params);
    },

    async queryTrade({ outTradeNo, tradeNo }) {
      const client = getSdk();
      const bizContent = {
        ...(outTradeNo ? { outTradeNo } : {}),
        ...(tradeNo ? { tradeNo } : {}),
      };
      const res = await client.exec("alipay.trade.query", { bizContent }, { validateSign: true });
      if (res?.code !== "10000") {
        if (res?.subCode === "ACQ.TRADE_NOT_EXIST") {
          return { exists: false, tradeStatus: "WAIT_BUYER_PAY", outTradeNo: outTradeNo ?? null, raw: res };
        }
        const detail = [res?.subCode || res?.code, res?.subMsg || res?.msg].filter(Boolean).join(": ");
        throw new Error(`支付宝查单失败（${detail || "unknown"}） / Alipay query failed (${detail || "unknown"})`);
      }
      return {
        exists: true,
        tradeStatus: res.tradeStatus,
        tradeNo: res.tradeNo ?? null,
        outTradeNo: res.outTradeNo ?? outTradeNo ?? null,
        totalAmount: res.totalAmount ?? null,
        buyerId: res.buyerUserId || res.buyerOpenId || res.buyerLogonId || null,
        raw: res,
      };
    },

    async refundTrade({ outTradeNo, tradeNo, refundAmountYuan, outRequestNo, refundReason }) {
      const client = getSdk();
      const bizContent = {
        refundAmount: refundAmountYuan,
        outRequestNo,
        ...(refundReason ? { refundReason } : {}),
        ...(outTradeNo ? { outTradeNo } : {}),
        ...(tradeNo ? { tradeNo } : {}),
      };
      try {
        const res = await client.exec("alipay.trade.refund", { bizContent }, { validateSign: true });
        if (res?.code === "10000") {
          return {
            ok: true,
            tradeNo: res.tradeNo ?? tradeNo ?? null,
            outTradeNo: res.outTradeNo ?? outTradeNo ?? null,
            refundFee: res.refundFee ?? refundAmountYuan,
            fundChange: res.fundChange ?? null,
            gmtRefundPay: res.gmtRefundPay ?? null,
            raw: res,
          };
        }
        return {
          ok: false,
          code: res?.code ?? null,
          msg: res?.msg ?? null,
          subCode: res?.subCode ?? null,
          subMsg: res?.subMsg ?? null,
          raw: res,
        };
      } catch (error) {
        return {
          ok: false,
          sdkError: true,
          code: error?.code ?? "SDK_ERROR",
          msg: error?.message ?? "Alipay refund error",
          subCode: error?.code ?? null,
          subMsg: error?.message ?? null,
        };
      }
    },

    verifyNotify(rawParams) {
      const params = parseNotifyParams(rawParams);
      if (!params || !params.sign) {
        return {
          ok: false,
          params,
          reason: "缺少支付宝异步通知签名 / Missing Alipay notify signature",
        };
      }
      if (params.app_id && sandboxConfig?.appId && String(params.app_id) !== String(sandboxConfig.appId)) {
        return {
          ok: false,
          params,
          reason: "通知 app_id 与当前应用不匹配 / Alipay notify app_id mismatch",
        };
      }
      const client = getSdk();
      const valid = Boolean(client.checkNotifySignV2(params));
      return {
        ok: valid,
        params,
        reason: valid ? undefined : "支付宝 RSA2 异步通知验签失败 / RSA2 notify signature verification failed",
      };
    },

    oauthAuthorizeUrl({ state, scope = "auth_user", redirectUri } = {}) {
      if (!sandboxConfig?.appId) {
        throw new Error("支付宝沙箱未配置 appId，无法生成 OAuth 链接 / Alipay appId missing for OAuth");
      }
      const url = new URL(sandboxConfig.oauthUrl);
      url.searchParams.set("app_id", sandboxConfig.appId);
      url.searchParams.set("scope", scope);
      const effectiveRedirect = redirectUri || sandboxConfig.oauthRedirectUri || "http://127.0.0.1:8787/payments/alipay/oauth/callback";
      url.searchParams.set("redirect_uri", effectiveRedirect);
      if (state) url.searchParams.set("state", String(state));
      return url.toString();
    },

    async settleOrder({ outRequestNo, tradeNo, royaltyParameters }) {
      const client = getSdk();
      try {
        const res = await client.exec("alipay.trade.order.settle", {
          bizContent: {
            outRequestNo,
            tradeNo,
            royaltyParameters,
          },
        }, { validateSign: true });
        if (res?.code === "10000") {
          return {
            ok: true,
            tradeNo: res.tradeNo ?? tradeNo,
            settleNo: res.settleNo ?? null,
            raw: res,
          };
        }
        return {
          ok: false,
          code: res?.code ?? null,
          msg: res?.msg ?? null,
          subCode: res?.subCode ?? null,
          subMsg: res?.subMsg ?? null,
          raw: res,
        };
      } catch (error) {
        return {
          ok: false,
          sdkError: true,
          code: error?.code ?? "SDK_ERROR",
          msg: error?.message ?? "Alipay order settle error",
          subCode: error?.code ?? null,
          subMsg: error?.message ?? null,
        };
      }
    },

    async transferToAccount({
      outBizNo,
      amountYuan,
      payeeIdentity,
      payeeIdentityType = "ALIPAY_LOGON_ID",
      payeeName = "",
      orderTitle = "AgentLand 卖家收入提现",
      remark = "",
    }) {
      const client = getSdk();
      const bizContent = {
        outBizNo,
        transAmount: amountYuan,
        productCode: "TRANS_ACCOUNT_NO_PWD",
        bizScene: "DIRECT_TRANSFER",
        orderTitle,
        ...(remark ? { remark } : {}),
        payeeInfo: {
          identity: payeeIdentity,
          identityType: payeeIdentityType,
          ...(payeeName ? { name: payeeName } : {}),
        },
      };
      try {
        const res = await client.exec("alipay.fund.trans.uni.transfer", { bizContent }, { validateSign: true });
        if (res?.code === "10000") {
          const status = String(res.status || "SUCCESS").toUpperCase();
          if (status === "FAIL" || status === "REFUND") {
            return {
              ok: false,
              status,
              code: res.code ?? null,
              msg: res.msg ?? null,
              subCode: res.subCode ?? status,
              subMsg: res.subMsg ?? `Transfer ${status}`,
              raw: res,
            };
          }
          return {
            ok: true,
            pending: status !== "SUCCESS",
            outBizNo: res.outBizNo ?? outBizNo,
            orderId: res.orderId ?? null,
            payFundOrderId: res.payFundOrderId ?? null,
            status,
            transDate: res.transDate ?? null,
            raw: res,
          };
        }
        return {
          ok: false,
          code: res?.code ?? null,
          msg: res?.msg ?? null,
          subCode: res?.subCode ?? null,
          subMsg: res?.subMsg ?? null,
          raw: res,
        };
      } catch (error) {
        return {
          ok: false,
          sdkError: true,
          code: error?.code ?? "SDK_ERROR",
          msg: error?.message ?? "Alipay fund transfer error",
          subCode: error?.code ?? null,
          subMsg: error?.message ?? null,
        };
      }
    },

    async oauthExchange(authCode) {
      const client = getSdk();
      const tokenRes = await client.exec("alipay.system.oauth.token", {
        grantType: "authorization_code",
        code: String(authCode),
      }, { validateSign: true });
      if (tokenRes?.subCode || (tokenRes?.code && tokenRes.code !== "10000") || (!tokenRes?.accessToken && !tokenRes?.userId && !tokenRes?.openId)) {
        const detail = [tokenRes?.subCode || tokenRes?.code, tokenRes?.subMsg || tokenRes?.msg].filter(Boolean).join(": ");
        return {
          ok: false,
          reason: `支付宝 OAuth 换取令牌失败（${detail || "invalid_auth_code"}） / Alipay OAuth token exchange failed (${detail || "invalid_auth_code"})`,
        };
      }
      let userInfo = {};
      if (tokenRes.accessToken) {
        try {
          const shareRes = await client.exec("alipay.user.info.share", {
            authToken: tokenRes.accessToken,
          }, { validateSign: true });
          if (shareRes && (!shareRes.code || shareRes.code === "10000")) {
            userInfo = shareRes;
          }
        } catch {
          // Sandbox apps without user.info.share permission still obtain userId/openId from oauth.token.
        }
      }
      const userId = userInfo.userId || tokenRes.userId || userInfo.openId || tokenRes.openId;
      const openId = userInfo.openId || tokenRes.openId || null;
      return {
        ok: true,
        userId: String(userId),
        openId: openId ? String(openId) : null,
        accountId: `alipay:${userId}`,
        nickName: userInfo.nickName || `支付宝用户 ${String(userId).slice(-4)}`,
        avatar: userInfo.avatar || null,
        verified: true,
      };
    },
  };
}
