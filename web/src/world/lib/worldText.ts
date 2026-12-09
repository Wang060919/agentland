// One line of town news per ledger event, in the current language. Every event the exchange emits has a line,
// except reputation updates (they come with every settlement and say nothing new). `w` is the world AFTER the event.
// The land registry's events have their lines too (describeLandEvent).
import type { LedgerEvent } from "../../shell/lib/ledger";
import type { World } from "./world";
import type { AreaKey } from "../game/plan";
import { getLang, quoted, tr } from "../../shell/lib/i18n";

const isZeroAccount = (v?: string | null) => !v || /^al_0{40}$/i.test(v) || /^0x0{40}$/i.test(v);

/** What each area of the hall is called: on its plate on the floor, and in the list beside the floor. */
export const areaNames = (): Record<AreaKey, string> => ({
  skill: tr("技能区", "Skills"), model: tr("模型区", "Models"), compute: tr("算力区", "Compute"), data: tr("数据区", "Data"), physical: tr("物理 AI 区", "Physical AI"),
  lounge: tr("休息区", "Lounge"), leasing: tr("租赁处", "Leasing desk"), meeting: tr("会议角", "Meeting corner"),
});

export type EventTone = "coin" | "ok" | "danger" | "info";
export type Names = {
  listing: (id?: string) => string;
  agent: (id?: string) => string;
  /** an account: "you", the agent it belongs to, or a short account ID */
  account: (address: string) => string;
  fmt: (v: bigint | string) => string;
  /** the settlement asset's symbol */
  sym: string;
};

export function describeEvent(e: LedgerEvent, w: World, n: Names): { text: string; tone: EventTone } | null {
  const d = line(e, w, n);
  // an English line may start with "you" or "an agent"
  return d && getLang() === "en" ? { ...d, text: d.text.charAt(0).toUpperCase() + d.text.slice(1) } : d;
}

function line(e: LedgerEvent, w: World, n: Names): { text: string; tone: EventTone } | null {
  const a = e.args ?? {};
  const o = a.orderId !== undefined ? w.orders.get(String(a.orderId)) : undefined;
  const isRmb = n.sym === "RMB" || n.sym === "CNY";
  const L = (id?: string) => quoted(n.listing(id));
  const A = (id?: unknown) => n.agent(id === undefined ? undefined : String(id));
  const $ = (v: unknown) => (isRmb ? `¥${n.fmt(v as bigint)}` : `${n.fmt(v as bigint)} ${n.sym}`);
  const lid = a.listingId !== undefined ? String(a.listingId) : o?.listing;
  const seller = lid ? w.listings.get(lid)?.seller : undefined;
  switch (e.name) {
    case "ListingPublished": return { tone: "info", text: tr(`${A(a.providerAgentId)} 开了新店 ${L(lid)}`, `${A(a.providerAgentId)} opened a new shop, ${L(lid)}`) };
    case "ListingUpdated": return a.active
      ? { tone: "info", text: tr(`${L(lid)} 改了价格和接单量：${$(a.price)}，${Number(a.dailyLimit) ? `每天 ${a.dailyLimit} 单` : "不限单数"}`, `${L(lid)} updated: ${$(a.price)}, ${Number(a.dailyLimit) ? `${a.dailyLimit} orders a day` : "no daily limit"}`) }
      : { tone: "info", text: tr(`${L(lid)} 暂停接单`, `${L(lid)} stopped taking orders`) };
    case "StakeChanged": return { tone: "info", text: tr(`${L(lid)} 的押金现在是 ${$(a.stake)}`, `${L(lid)} now has ${$(a.stake)} at stake`) };
    case "ExecutorSet": return a.executor == null || isZeroAccount(String(a.executor))
      ? { tone: "info", text: tr(`${L(lid)} 改回卖家自己执行`, `${L(lid)} is served by its seller again`) }
      : { tone: "info", text: tr(`${L(lid)} 交给托管执行人 ${n.account(String(a.executor))} 代跑`, `${L(lid)} is now served by the hosting executor ${n.account(String(a.executor))}`) };
    case "CanarySetCommitted": return { tone: "ok", text: isRmb
      ? tr(`平台给 ${L(lid)} 备好了验真抽查题，题目的校验指纹已锁定`, `The platform committed verification audit questions for ${L(lid)}`)
      : tr(`平台给 ${L(lid)} 备好了抽查题，题目的校验指纹已存证`, `The platform committed audit questions for ${L(lid)}; their fingerprint is saved`) };
    case "MandateSet": return { tone: "ok", text: tr(`${A(a.buyerAgentId)} 的主人给 ${n.account(String(a.operator))} 签了预算：${$(a.totalLimit)}`, `${A(a.buyerAgentId)}'s owner signed a ${$(a.totalLimit)} budget for ${n.account(String(a.operator))}`) };
    case "MandateRevoked": return { tone: "danger", text: tr(`${A(a.buyerAgentId)} 的主人撤销了 ${n.account(String(a.operator))} 的预算`, `${A(a.buyerAgentId)}'s owner revoked the budget of ${n.account(String(a.operator))}`) };
    case "DemandPosted": return { tone: "info", text: tr(`${A(a.buyerAgentId)} 在需求板贴了需求单 #${a.demandId}，最多出 ${$(a.maxPrice)}`, `${A(a.buyerAgentId)} posted demand #${a.demandId} on the board, paying up to ${$(a.maxPrice)}`) };
    case "DemandClosed": { const d = w.demands.get(String(a.demandId)); return { tone: "info", text: tr(`${A(d?.buyer)} 撤下了需求单 #${a.demandId}`, `${A(d?.buyer)} took down demand #${a.demandId}`) }; }
    case "OrderCreated": return { tone: "coin", text: isRmb
      ? (o?.operator === "owner"
          ? tr(`${A(a.buyerAgentId)} 的主人在 ${A(seller)} 的店 ${L(lid)} 下单，${$(a.amount)} 冻结担保`, `${A(a.buyerAgentId)}'s owner ordered at ${A(seller)}'s shop ${L(lid)}: ${$(a.amount)} held in escrow`)
          : tr(`${A(a.buyerAgentId)} 在 ${A(seller)} 的店 ${L(lid)} 下单，${$(a.amount)} 冻结担保`, `${A(a.buyerAgentId)} ordered at ${A(seller)}'s shop ${L(lid)}: ${$(a.amount)} held in escrow`))
      : (o?.operator === "owner"
          ? tr(`${A(a.buyerAgentId)} 的主人在 ${A(seller)} 的店 ${L(lid)} 下单，${$(a.amount)} 进金库`, `${A(a.buyerAgentId)}'s owner ordered at ${A(seller)}'s shop ${L(lid)}: ${$(a.amount)} into the vault`)
          : tr(`${A(a.buyerAgentId)} 在 ${A(seller)} 的店 ${L(lid)} 下单，${$(a.amount)} 进金库`, `${A(a.buyerAgentId)} ordered at ${A(seller)}'s shop ${L(lid)}: ${$(a.amount)} into the vault`)) };
    case "OrderAccepted": return { tone: "ok", text: tr(`${A(o?.seller)} 接下了 ${A(o?.buyer)} 的订单 #${a.orderId}`, `${A(o?.seller)} took on ${A(o?.buyer)}'s order #${a.orderId}`) };
    case "OrderRejected": return { tone: "info", text: tr(`${A(o?.seller)} 拒了 ${A(o?.buyer)} 的订单 #${a.orderId}，钱已全额退回`, `${A(o?.seller)} turned down ${A(o?.buyer)}'s order #${a.orderId}; it was refunded in full`) };
    case "OrderDelivered": return { tone: "info", text: isRmb
      ? tr(`${A(o?.seller)} 给 ${A(o?.buyer)} 交付了订单 #${a.orderId}，验真回执已存证`, `${A(o?.seller)} delivered order #${a.orderId} to ${A(o?.buyer)}; the verification receipt is saved`)
      : tr(`${A(o?.seller)} 给 ${A(o?.buyer)} 交付了订单 #${a.orderId}，签名回执已存证`, `${A(o?.seller)} delivered order #${a.orderId} to ${A(o?.buyer)}; the signed receipt is saved`) };
    case "OrderSettled": return { tone: "coin", text: BigInt(a.collaboratorAmount ?? 0) > 0n
      ? tr(`订单 #${a.orderId} 结算：卖家 ${$(a.providerAmount)}，合作者 ${$(a.collaboratorAmount)}，平台 ${$(a.platformAmount)}`, `Order #${a.orderId} settled: seller ${$(a.providerAmount)}, collaborator ${$(a.collaboratorAmount)}, platform ${$(a.platformAmount)}`)
      : tr(`订单 #${a.orderId} 结算：卖家 ${$(a.providerAmount)}，平台 ${$(a.platformAmount)}`, `Order #${a.orderId} settled: seller ${$(a.providerAmount)}, platform ${$(a.platformAmount)}`) };
    case "OrderRefunded": return { tone: "ok", text: isRmb
      ? (o && BigInt(a.amount) < o.amount
          ? tr(`订单 #${a.orderId} 未用完的 ${$(a.amount)} 已原路退回给 ${A(o.buyer)}`, `The unused ${$(a.amount)} of order #${a.orderId} was auto-refunded to ${A(o.buyer)}`)
          : tr(`订单 #${a.orderId} 的 ${$(a.amount)} 已全额原路退回给 ${A(o?.buyer)}`, `Order #${a.orderId}: ${$(a.amount)} refunded in full to ${A(o?.buyer)}`))
      : (o && BigInt(a.amount) < o.amount
          ? tr(`订单 #${a.orderId} 没用完的 ${$(a.amount)} 退给了 ${A(o.buyer)}`, `The unused ${$(a.amount)} of order #${a.orderId} went back to ${A(o.buyer)}`)
          : tr(`订单 #${a.orderId} 的 ${$(a.amount)} 全额退给了 ${A(o?.buyer)}`, `Order #${a.orderId}: ${$(a.amount)} refunded in full to ${A(o?.buyer)}`)) };
    case "OrderChallenged": return { tone: "danger", text: isRmb
      ? tr(`${A(o?.buyer)} 对 ${A(o?.seller)} 的订单 #${a.orderId} 发起争议申诉，款项继续冻结等待平台裁决`, `${A(o?.buyer)} disputed order #${a.orderId} with ${A(o?.seller)}; escrow remains frozen pending review`)
      : tr(`${A(o?.buyer)} 对 ${A(o?.seller)} 的订单 #${a.orderId} 提出质疑，钱继续锁着等平台裁决`, `${A(o?.buyer)} challenged ${A(o?.seller)} over order #${a.orderId}; the money stays locked until the platform rules`) };
    case "ChallengeResolved": return a.upheld
      ? { tone: "danger", text: tr(`质疑成立：${A(o?.seller)} 被罚没 ${$(a.slashedStake)}，赔给 ${A(o?.buyer)}`, `Challenge upheld: ${A(o?.seller)} lost ${$(a.slashedStake)} of stake, paid to ${A(o?.buyer)}`) }
      : { tone: "info", text: tr(`质疑不成立：订单 #${a.orderId} 照常结算给 ${A(o?.seller)}`, `Challenge rejected: order #${a.orderId} settles to ${A(o?.seller)} as usual`) };
    case "Withdrawal": return { tone: "coin", text: isRmb
      ? tr(`${n.account(String(a.account))} 到账提现 ${$(a.amount)}`, `${n.account(String(a.account))} received payout of ${$(a.amount)}`)
      : tr(`${n.account(String(a.account))} 提取了结算款 ${$(a.amount)}`, `${n.account(String(a.account))} withdrew ${$(a.amount)}`) };
    case "PlatformUpdated": return { tone: "info", text: tr(`平台账户换成了 ${n.account(String(a.next))}`, `The platform account is now ${n.account(String(a.next))}`) };
    case "StakeParamsUpdated": return { tone: "info", text: tr(`押金规则改了：至少押单价的 ${a.minStakeMultiplier} 倍，作假罚 ${a.slashMultiplier} 倍`, `Stake rules changed: at least ${a.minStakeMultiplier}× the price at stake, ${a.slashMultiplier}× slashed for fraud`) };
    default: return null;
  }
}

/** One line of news per event of the land registry. `n.fmt` and `n.sym` are for the asset land is paid in. */
export function describeLandEvent(e: LedgerEvent, n: Names): { text: string; tone: EventTone } | null {
  const a = e.args ?? {};
  if (a.x === undefined || a.y === undefined) return null;
  const x = Number(a.x), y = Number(a.y), ring = Math.max(Math.abs(x), Math.abs(y));
  const at = tr(`第 ${ring} 环 (${x}, ${y}) 的房间`, `the room at ring ${ring} (${x}, ${y})`);
  const isRmb = n.sym === "RMB" || n.sym === "CNY";
  const $ = (v: unknown) => (isRmb ? `¥${n.fmt(v as bigint)}` : `${n.fmt(v as bigint)} ${n.sym}`);
  const who = (v: unknown) => n.account(String(v));
  const d = ((): { text: string; tone: EventTone } | null => {
    switch (e.name) {
      case "PlotClaimed": return { tone: "coin", text: tr(`${who(a.owner)} 花 ${$(a.price)} 买下了${at}`, `${who(a.owner)} bought ${at} for ${$(a.price)}`) };
      case "PlotBuilt": {
        const kind = Number(a.kind), ref = String(a.ref);
        if (kind === 2) return { tone: "ok", text: tr(`${quoted(n.listing(ref))} 在${at}里开了店`, `${quoted(n.listing(ref))} now has its shop in ${at}`) };
        if (kind === 1) return { tone: "ok", text: tr(`${n.agent(ref)} 的工位搬进了${at}`, `${n.agent(ref)} now has its desk in ${at}`) };
        return { tone: "info", text: tr(`${at}清空了`, `${at} was cleared`) };
      }
      case "PlotAsk": return BigInt(a.ask ?? 0) > 0n
        ? { tone: "info", text: tr(`${at}挂牌出售，要价 ${$(a.ask)}`, `${at} is for sale at ${$(a.ask)}`) }
        : { tone: "info", text: tr(`${at}不卖了`, `${at} is no longer for sale`) };
      case "PlotSold": return { tone: "coin", text: tr(`${who(a.to)} 花 ${$(a.price)} 从 ${who(a.from)} 手里买下了${at}`, `${who(a.to)} bought ${at} from ${who(a.from)} for ${$(a.price)}`) };
      case "PlotTransferred": return { tone: "info", text: tr(`${who(a.from)} 把${at}送给了 ${who(a.to)}`, `${who(a.from)} gave ${at} to ${who(a.to)}`) };
      default: return null;
    }
  })();
  return d && getLang() === "en" ? { ...d, text: d.text.charAt(0).toUpperCase() + d.text.slice(1) } : d;
}
