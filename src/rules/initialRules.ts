import type { NotificationRuleDTO } from "@/api/contracts";
import { newRuleKey, type StoredRule } from "./ruleUtils";

/**
 * Validation rules a network starts with the first time it is opened.
 *
 * These are normal editable rules: the Rules panel can still add, edit or
 * delete them, and the editor's placeholder rule (`defaultRuleJson`) is
 * unchanged. Rule checks therefore keep using the same rule pipeline.
 */
const INITIAL_RULES_BY_NETWORK: Record<string, readonly NotificationRuleDTO[]> = {
  "order-net": [
    {
      id: "Order-Has-Payment",
      description: "Every order has at least one payment",
      active: true,
      matchExpression:
        "nodes.filter(n, n.$ns == 'Order').all(o, o.$to.exists(p, p.$ns == 'Payment'))",
      notify: {
        channels: ["web-console"],
        message: "Failed: Every order must have at least one payment",
      },
    },
    {
      id: "Payment-Total-Amount-2500",
      description: "Total payment amount is at least 2500",
      active: true,
      matchExpression:
        "sum(nodes.filter(n, n.$ns == 'Payment').map(n, double(n.data.amount))) >= 2500",
      notify: {
        channels: ["web-console"],
        message: "Failed: Total payment amount is less than 2500",
      },
    },
    {
      id: "Order-Has-Country",
      description: "Every order belongs to an existing country",
      active: true,
      matchExpression:
        "nodes.filter(n, n.$ns == 'Order').all(o, o.$to.exists(c, c.$ns == 'CountryCode'))",
      notify: {
        channels: ["web-console"],
        message: "Failed: Every order must have at least one country",
      },
    },
    {
      id: "Order-Has-Owner",
      description: "Every order has an order owner",
      active: false,
      matchExpression:
        "nodes.filter(n, n.$ns == 'Order').all(o, o.$to.exists(oo, oo.$ns == 'OrderOwner'))",
      notify: {
        channels: ["web-console"],
        message: "Failed: Every order must have an order owner",
      },
    },
    {
      id: "Payment-Has-Detail",
      description: "Every payment has a payment detail",
      active: false,
      matchExpression:
        "nodes.filter(n, n.$ns == 'Payment').all(p, p.$to.exists(pd, pd.$ns == 'PaymentDetail'))",
      notify: {
        channels: ["web-console"],
        message: "Failed: Every payment must have a payment detail",
      },
    },
  ],
};

/**
 * Build fresh editor entries for a network's initial rules. Returns `[]` for
 * networks that do not seed any rules.
 */
export function initialRulesForNetwork(networkId: string): StoredRule[] {
  return (INITIAL_RULES_BY_NETWORK[networkId] ?? []).map((rule) => ({
    key: newRuleKey(),
    raw: JSON.stringify(rule, null, 2),
  }));
}
