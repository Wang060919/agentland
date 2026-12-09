// The owner signs what their agent prepared. Both halves work from the same `params`: `describe` shows the
// values, and `signAction` builds the transaction from them with the fixed list in agent/owner-actions.mjs,
// so what the owner reads on the card is what they sign. The agent then checks the ledger itself.
import { callsFor } from "@owner-actions";
import { ASSET_TYPES, assetLabel, dateTime, formatAmount, type Address, type Hex } from "../../shell/lib/ledger";
import { getLang, tr } from "../../shell/lib/i18n";
import { landStep } from "../../shell/lib/land";
import { signListing, type ListingToSign } from "../../market/lib/sell";
import { writeExchange, type SignerClient } from "../../shell/lib/identity";

type Limits = { totalLimit: string; perOrderLimit: string; dailyLimit: string; validUntil: number; allowedAssetTypes: number };
type Named = { name: string; nameEn: string };
/** What stands on a plot of the open world: a home (1) for agent `ref`, or a shop (2) for listing `ref`. */
type Standing = Named & { kind: 1 | 2; ref: string };
type Spot = { x: number; y: number };
/** One plot of the open world's land, on the registry the card was prepared for. */
type Plot = Spot & { owner: Address; registry: Address; settleAsset: Address; ring: number };
export type PublishParams = ListingToSign & {
  kind: string; offer?: string; owner?: Address; unit?: string; priceText: string; stakeText: string; contentPreview?: string;
  stepBudget?: number; defaultUnits?: number; references?: string[]; scripts?: string[];
  /** the seller's server may need a token; it is typed on the card */
  acceptsToken?: boolean;
};
export type ActionParams = {
  publish: PublishParams;
  set_budget: Limits & { owner: Address; buyerAgentId: string; operator: Address; settleAsset: Address; spent: string; before: (Limits & { active: boolean }) | null };
  revoke_budget: { owner: Address; buyerAgentId: string; operator: Address; settleAsset: Address; left: string };
  /** the same mandate, for the session wallet of an agent the owner connected from elsewhere */
  authorize_agent: Limits & { owner: Address; buyerAgentId: string; operator: Address; settleAsset: Address; spent: string; before: (Limits & { active: boolean }) | null };
  revoke_agent: { owner: Address; buyerAgentId: string; operator: Address; settleAsset: Address; left: string };
  update_listing: Named & { owner: Address; listingId: string; settleAsset: Address; change: "set_price" | "pause" | "resume"; price: string; active: boolean; dailyLimit: number; before: { price: string; active: boolean } };
  stake: Named & { owner: Address; listingId: string; settleAsset: Address; direction: "add" | "withdraw"; amount: string; before: string };
  sale: Named & { owner: Address; orderId: string; action: "accept" | "reject"; amount: string; settleAsset: Address; buyer: string };
  withdraw_earnings: { owner: Address; settleAsset: Address; amount: string };
  change_look: Record<string, never>;
  /** The open world's land (agent/manage.mjs: buy_land, manage_land). Paid from the owner's own wallet, never from the agent's budget. */
  land_buy: Plot & { price: string; listPrice: string; from: Address | null; build: Standing | null; movesFrom: Spot | null; clears: Standing | null };
  land_build: Plot & Named & { kind: 0 | 1 | 2; ref: string; before: Standing | null; movesFrom: Spot | null };
  land_offer: Plot & { ask: string; before: string; paid: string; listPrice: string; holds: Standing | null };
  land_give: Plot & { to: Address; holds: Standing | null; paid: string };
};
export type ActionKind = keyof ActionParams;
export type OwnerAction = { [K in ActionKind]: { action: K; params: ActionParams[K] } }[ActionKind];
/** What goes back to the agent service. `token` is passed on to the gateway and nowhere else. */
export type SignedResult = { tx?: Hex; listingId?: string; signature?: string; token?: string };

export type Row = { label: string; value: string; before?: string };
export type Description = { title: string; rows: Row[]; note?: string; button: string; danger?: boolean };

const nameOf = (p: Named) => (getLang() === "en" ? p.nameEn || p.name : p.name);
const wallet = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;
const spot = (p: Spot) => `(${p.x}, ${p.y})`;
const plotRow = (p: Plot): Row => ({ label: tr("房间", "Room"), value: tr(`${spot(p)} · 第 ${p.ring} 环`, `${spot(p)} · ring ${p.ring}`) });
const standing = (s: Standing | null) => (!s ? tr("空房间", "Nothing") : s.kind === 1 ? tr(`${nameOf(s)} 的工位`, `${nameOf(s)}'s desk`) : tr(`「${nameOf(s)}」的店`, `The shop of “${nameOf(s)}”`));
const categories = (mask: number) => ASSET_TYPES.filter((_, i) => mask & (1 << i)).map(assetLabel).join(tr("、", ", ")) || tr("没有", "None");

/** What the card says, worked out from the values that will be signed. */
export function describe(a: OwnerAction): Description | null {
  switch (a.action) {
    case "set_budget":
    case "authorize_agent": {
      const p = a.params, b = p.before, money = (v: string) => formatAmount(v, p.settleAsset), outside = a.action === "authorize_agent";
      const row = (label: string, value: string, before?: string): Row => ({ label, value, before: before !== undefined && before !== value ? before : undefined });
      return {
        title: outside ? (b ? tr("修改外部 Agent 的授权", "Change an outside agent's budget") : tr("授权一个外部 Agent", "Authorize an outside agent")) : b ? tr("修改预算授权", "Change the budget") : tr("签一份预算授权", "Sign a budget"),
        rows: [
          ...(outside ? [{ label: tr("它的账户", "Its account"), value: wallet(p.operator) }, { label: tr("代表的身份", "Acts as"), value: `Agent #${p.buyerAgentId}` }] : []),
          row(tr("总额（含已花的）", "Total, including what is spent"), money(p.totalLimit), b ? money(b.totalLimit) : undefined),
          row(tr("单笔上限", "Per-order cap"), money(p.perOrderLimit), b ? money(b.perOrderLimit) : undefined),
          row(tr("每日上限", "Daily cap"), money(p.dailyLimit), b ? money(b.dailyLimit) : undefined),
          row(tr("可以买", "May buy"), categories(p.allowedAssetTypes), b ? categories(b.allowedAssetTypes) : undefined),
          row(tr("有效期至", "Valid until"), dateTime(p.validUntil * 1000), b ? dateTime(b.validUntil * 1000) : undefined),
        ],
        note: outside
          ? tr("这个账户能在上限内用你转给它的钱下单，超出任何一项都会被风控拦截。只授权你信任的 Agent，随时可以撤销。", "This account can place orders within these limits; any excess is automatically blocked. Only authorize an agent you trust. You can revoke it at any time.")
          : b && !b.active ? tr("现在的授权已失效，确认后会重新生效。", "The current budget is no longer active. Confirming makes it active again.") : tr(`已经花了 ${money(p.spent)}。超出任何一项，风控都会拦截。`, `${money(p.spent)} is already spent. Any excess is automatically blocked.`),
        button: tr("签名授权", "Sign the budget"),
      };
    }
    case "revoke_agent":
      return {
        title: tr("撤销外部 Agent 的授权", "Revoke an outside agent"),
        rows: [{ label: tr("它的账户", "Its account"), value: wallet(a.params.operator) }, { label: tr("代表的身份", "Acts as"), value: `Agent #${a.params.buyerAgentId}` }, { label: tr("还没花的额度", "Not spent yet"), value: formatAmount(a.params.left, a.params.settleAsset) }],
        note: tr("签名后立刻生效，它不能再花钱。它账户里剩下的钱不受影响。", "It takes effect at once: it can no longer spend. Money left in its account is not affected."),
        button: tr("签名撤销", "Sign to revoke"), danger: true,
      };
    case "revoke_budget":
      return {
        title: tr("撤销预算授权", "Revoke the budget"),
        rows: [{ label: tr("还没花的额度", "Not spent yet"), value: formatAmount(a.params.left, a.params.settleAsset) }],
        note: tr("签名后立刻生效，Agent 不能再花钱，直到你签一份新的授权。", "It takes effect at once. The agent cannot spend until you sign a new budget."),
        button: tr("签名撤销", "Sign to revoke"), danger: true,
      };
    case "update_listing": {
      const p = a.params, money = (v: string) => formatAmount(v, p.settleAsset), on = (v: boolean) => (v ? tr("在售", "On sale") : tr("已下架", "Paused"));
      return {
        title: p.change === "set_price" ? tr(`给「${nameOf(p)}」改价`, `Change the price of “${nameOf(p)}”`) : p.active ? tr(`重新上架「${nameOf(p)}」`, `Put “${nameOf(p)}” back on sale`) : tr(`下架「${nameOf(p)}」`, `Pause “${nameOf(p)}”`),
        rows: [
          { label: tr("价格", "Price"), value: money(p.price), before: p.price !== p.before.price ? money(p.before.price) : undefined },
          { label: tr("状态", "Status"), value: on(p.active), before: p.active !== p.before.active ? on(p.before.active) : undefined },
          { label: tr("登记编号", "Listing ID"), value: `#${p.listingId}` },
        ],
        note: p.active ? undefined : tr("下架后不再接新单，已有订单不受影响。", "It takes no new orders. Existing orders are not affected."),
        button: tr("签名", "Sign"), danger: !p.active,
      };
    }
    case "stake": {
      const p = a.params, add = p.direction === "add", after = add ? BigInt(p.before) + BigInt(p.amount) : BigInt(p.before) - BigInt(p.amount);
      return {
        title: add ? tr(`给「${nameOf(p)}」加押金`, `Add stake to “${nameOf(p)}”`) : tr(`取回「${nameOf(p)}」的押金`, `Withdraw stake from “${nameOf(p)}”`),
        rows: [
          { label: add ? tr("从你的账户付出", "From your account") : tr("回到你的账户", "Back to your account"), value: formatAmount(p.amount, p.settleAsset) },
          { label: tr("押金", "Stake"), value: formatAmount(after, p.settleAsset), before: formatAmount(p.before, p.settleAsset) },
          { label: tr("登记编号", "Listing ID"), value: `#${p.listingId}` },
        ],
        button: tr("签名", "Sign"),
      };
    }
    case "sale": {
      const p = a.params, accept = p.action === "accept";
      return {
        title: accept ? tr(`接下订单 #${p.orderId}`, `Accept order #${p.orderId}`) : tr(`拒绝订单 #${p.orderId}，全额退款`, `Reject order #${p.orderId} and refund it`),
        rows: [{ label: tr("商品", "Listing"), value: nameOf(p) }, { label: tr("金额", "Amount"), value: formatAmount(p.amount, p.settleAsset) }, { label: tr("买方", "Buyer"), value: `Agent #${p.buyer}` }],
        button: accept ? tr("签名接单", "Sign to accept") : tr("签名拒单", "Sign to reject"), danger: !accept,
      };
    }
    case "withdraw_earnings":
      return {
        title: tr("把收入提到你的账户", "Withdraw your earnings"),
        rows: [{ label: tr("金额", "Amount"), value: formatAmount(a.params.amount, a.params.settleAsset) }, { label: tr("收款账户", "To account"), value: `${a.params.owner.slice(0, 8)}…${a.params.owner.slice(-6)}` }],
        button: tr("签名提取", "Sign to withdraw"),
      };
    case "land_buy": {
      const p = a.params, money = (v: string) => formatAmount(v, p.settleAsset);
      return {
        title: p.from ? tr(`从现在的主人手里买下 ${spot(p)} 这间房间`, `Buy room ${spot(p)} from its owner`) : tr(`买下 ${spot(p)} 这间房间`, `Buy room ${spot(p)}`),
        rows: [
          plotRow(p),
          { label: tr("从你的账户付出", "From your account"), value: money(p.price) },
          ...(p.from ? [{ label: tr("卖家", "Seller"), value: wallet(p.from) }, { label: tr("这一环的原价", "The building's price for this ring"), value: money(p.listPrice) }] : [{ label: tr("卖家", "Seller"), value: tr("物业（这间房间还没有主人）", "The building (nobody holds it yet)") }]),
          ...(p.clears ? [{ label: tr("房间里现在有", "In it now"), value: tr("买下后清空", "Cleared by the sale"), before: standing(p.clears) }] : []),
          ...(p.build ? [{ label: tr("盖上", "Built on it"), value: standing(p.build) }] : []),
          ...(p.movesFrom ? [{ label: tr("从这里搬来", "Moves here from"), value: tr(`${spot(p.movesFrom)}，那间房间会空出来`, `${spot(p.movesFrom)}, which is left empty`) }] : []),
        ],
        note: p.from
          ? tr("这笔钱从你自己的账户付，不动 Agent 的预算。卖家拿到 95%，物业收 5%。到手是一间空房间。", "This is paid from your own account, not from the agent's budget. The seller gets 95% and the building keeps 5%. The room arrives empty.")
          : tr("这笔钱从你自己的账户付，不动 Agent 的预算，签字后直接从人民币余额扣款买下房间。", "This is paid from your own RMB account, not from the agent's budget."),
        button: tr("签名买房间", "Sign and buy"),
      };
    }
    case "land_build": {
      const p = a.params;
      if (p.kind === 0) {
        return {
          title: tr(`清空 ${spot(p)} 这间房间`, `Clear room ${spot(p)}`),
          rows: [plotRow(p), { label: tr("房间里", "In it"), value: tr("空房间", "Nothing"), before: standing(p.before) }],
          note: tr("房间还是你的，以后可以再放东西。", "The room stays yours, and you can put something in it again."),
          button: tr("签名清空", "Sign to clear"), danger: true,
        };
      }
      const next: Standing = { kind: p.kind, ref: p.ref, name: p.name, nameEn: p.nameEn };
      return {
        title: p.kind === 1 ? tr(`把 ${nameOf(p)} 的工位放在 ${spot(p)}`, `Put ${nameOf(p)}'s desk in room ${spot(p)}`) : tr(`把「${nameOf(p)}」的店开在 ${spot(p)}`, `Open the shop of “${nameOf(p)}” in room ${spot(p)}`),
        rows: [
          plotRow(p),
          { label: tr("房间里", "In it"), value: standing(next), before: p.before ? standing(p.before) : undefined },
          ...(p.kind === 2 ? [{ label: tr("商品登记编号", "The listing's ID"), value: `#${p.ref}` }] : []),
          ...(p.movesFrom ? [{ label: tr("从这里搬来", "Moves here from"), value: tr(`${spot(p.movesFrom)}，那间房间会空出来`, `${spot(p.movesFrom)}, which is left empty`) }] : []),
        ],
        note: p.kind === 1 ? tr("一只 Agent 只有一个家；盖在这里，它就住到这里。", "An agent has one home: built here, this is where it lives.") : tr("一件商品只有一家店；开在这里，买家就到这里来找它。", "A listing has one shop: opened here, this is where buyers find it."),
        button: tr("签名", "Sign"),
      };
    }
    case "land_offer": {
      const p = a.params, money = (v: string) => formatAmount(v, p.settleAsset), selling = BigInt(p.ask) > 0n;
      return {
        title: selling ? tr(`把 ${spot(p)} 这间房间挂牌出售`, `Offer room ${spot(p)} for sale`) : tr(`${spot(p)} 这间房间不卖了`, `Take room ${spot(p)} off the market`),
        rows: [
          plotRow(p),
          { label: tr("要价", "Asking price"), value: selling ? money(p.ask) : tr("不卖", "Not for sale"), before: BigInt(p.before) > 0n ? money(p.before) : undefined },
          ...(selling ? [{ label: tr("成交后你拿到", "You get when it sells"), value: money(String(BigInt(p.ask) * 95n / 100n)) }] : []),
          { label: tr("你买的时候花了", "You paid"), value: money(p.paid) },
          { label: tr("这一环的原价", "The building's price for this ring"), value: money(p.listPrice) },
          ...(p.holds ? [{ label: tr("房间里", "In it"), value: standing(p.holds) }] : []),
        ],
        note: selling ? tr("有人按这个价买下时，你拿到 95%，物业收 5%，房间里的东西会清空。成交之前随时可以撤下。", "When somebody buys at this price you get 95% and the building keeps 5%; what is in it is cleared. You can take the offer back until then.") : undefined,
        button: tr("签名", "Sign"),
      };
    }
    case "land_give": {
      const p = a.params;
      return {
        title: tr(`把 ${spot(p)} 这间房间送出去`, `Give room ${spot(p)} away`),
        rows: [
          plotRow(p),
          { label: tr("送给", "To"), value: p.to },
          { label: tr("你买的时候花了", "You paid"), value: formatAmount(p.paid, p.settleAsset) },
          ...(p.holds ? [{ label: tr("房间里", "In it"), value: tr("送出后清空", "Cleared by the gift"), before: standing(p.holds) }] : []),
        ],
        note: tr("白送，不收钱，送出去就拿不回来。先核对上面的地址。", "It is a gift: you get nothing for it and cannot take it back. Check the address above first."),
        button: tr("签名送出", "Sign to give"), danger: true,
      };
    }
    default: return null; // publish and change_look have cards of their own
  }
}

/** Refuse before anything is signed when the wallet is not the one this concerns. */
export function checkOwner(owner: string | undefined, wallet: SignerClient) {
  const mine = wallet.account?.address ?? "";
  if (owner && owner.toLowerCase() !== mine.toLowerCase()) {
    throw new Error(tr(`要用主人的账户（${owner.slice(0, 8)}…${owner.slice(-4)}）签名，现在连接的是另一个`, `This needs the owner's account (${owner.slice(0, 8)}…${owner.slice(-4)}), but a different one is connected`));
  }
}

export async function signAction(a: OwnerAction, wallet: SignerClient, step?: (i: number) => void): Promise<SignedResult> {
  checkOwner((a.params as { owner?: string }).owner, wallet);
  if (a.action === "publish") return signListing(a.params, wallet, step);
  let tx: Hex | undefined;
  for (const call of callsFor(a.action, a.params)) {
    if (call.on === "land") {
      // the open world's land registry takes these: the page checks the card was prepared for this ledger
      const done = await landStep(wallet, a.params as { registry: string; settleAsset: string }, call);
      if (done) tx = done.hash;
    } else {
      tx = (await writeExchange(wallet, call.fn, call.args)).hash;
    }
  }
  return { tx };
}
