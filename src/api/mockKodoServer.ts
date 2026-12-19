import {
  Kodo,
  KodoNotifier,
  MemoryProvider,
  NodeTranslator,
  type DataNode,
  type LinkNode,
  type NotificationRule,
  type QueryNode,
  type QueryExpression,
} from "kodo-core";

import { COUNTRY_CODE_NS, CountryCodeProvider } from "./countryCodeProvider";
import type { IKodoServer } from "./IKodoServer";
import type {
  DataModelDTO,
  DataNodeDTO,
  DataNodeRefDTO,
  LinkNodeDTO,
  LookupRequestDTO,
  LookupResponseDTO,
  NetworkDTO,
  NetworkSummaryDTO,
  NotificationRuleDTO,
  WebConsoleBatchDTO,
} from "./contracts";
import { WebConsoleNotifier } from "./WebConsoleNotifier";

/* ------------------------------------------------------------------ *
 * Simulated web tier.
 *
 * This class plays the role a real HTTP server would play: it owns the
 * kodo-core instances (Kodo + NodeTranslator + MemoryProvider), exposes a
 * network catalog + data models, and executes `kodo.lookup()` / `explore()`.
 *
 * Swap this for an HTTP-backed implementation of `IKodoServer` when a real
 * web server exists.
 * ------------------------------------------------------------------ */

interface SeedRow {
  ns: string;
  data: Record<string, unknown>;
}

interface LinkDef {
  $from: string;
  $to: string;
  $fromField: string;
  $op: string;
  $toField: string;
}

interface NetworkDef {
  id: string;
  name: string;
  dataModels: DataModelDTO[];
  rows: SeedRow[];
  links: LinkDef[];
}

/**
 * De-duplicate the DataNode neighbours kodo-core records on `$from` / `$to`.
 * The same neighbour can be reached through more than one link, so the wire
 * DTO keeps one reference per target node.
 */
function nodeRefs(nodes: DataNode<unknown>[]): DataNodeRefDTO[] {
  const seen = new Set<string>();
  const refs: DataNodeRefDTO[] = [];
  for (const node of nodes) {
    const key = `${node.$ns}.${String(node.$id)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ $ns: node.$ns, $id: node.$id });
  }
  return refs;
}

export class MockKodoServer implements IKodoServer {
  private readonly networkDefs = new Map<string, NetworkDef>();
  private readonly kodos = new Map<string, Kodo>();
  /** One evaluation/notification engine per Kodo instance. */
  private readonly notifiers = new Map<string, KodoNotifier>();
  /** One WebConsole sink per Kodo instance, registered with its notifier. */
  private readonly webConsoles = new Map<string, WebConsoleNotifier>();
  private consoleSeq = 0;

  constructor() {
    this.registerNetworks();
  }

  /* ------------------------------ catalog ------------------------------ */

  async listNetworks(): Promise<NetworkSummaryDTO[]> {
    return Array.from(this.networkDefs.values()).map((d) => ({
      id: d.id,
      name: d.name,
    }));
  }

  async getNetwork(id: string): Promise<NetworkDTO> {
    const def = this.requireNetwork(id);
    return {
      id: def.id,
      name: def.name,
      linkNodes: def.links.map((l) => this.toLinkNodeDTO(l)),
      dataModels: def.dataModels,
    };
  }

  async getDataModel(networkId: string, ns: string): Promise<DataModelDTO> {
    const def = this.requireNetwork(networkId);
    const dm = def.dataModels.find((m) => m.name === ns);
    if (!dm) {
      throw new Error(`Data model not found: ${ns}`);
    }
    return dm;
  }

  /* ------------------------------ lookup ------------------------------ */

  async lookup(req: LookupRequestDTO): Promise<LookupResponseDTO> {
    const kodo = this.kodos.get(req.networkId);
    if (!kodo) {
      throw new Error(`Network not found: ${req.networkId}`);
    }

    // Apply the KodoOption (tierLimit / limit / recursion / cache) from the UI.
    kodo.setOption({
      tierLimit: req.options.tierLimit ?? 0,
      limit: req.options.limit ?? 10,
      recursion: req.options.recursion ?? true,
      cache: req.options.cache ?? false,
    });

    const queryNode: QueryNode<unknown> = {
      $ns: req.ns,
      expression: req.expression as QueryExpression<unknown>,
    };

    const dataNodes = await kodo.explore(queryNode);
    const consoleBatch = await this.runRuleChecks(
      req.networkId,
      req.ns,
      req.rules ?? [],
      dataNodes,
    );

    return {
      nodes: dataNodes.map((dn) => this.toDataNodeDTO(dn)),
      console: consoleBatch,
    };
  }

  /* ------------------------------ helpers ------------------------------ */

  /**
   * Run kodo-core's notification engine and collect the `web-console`
   * channel's output into one batch.
   *
   * kodo-core 0.2.0 evaluates rules through `KodoNotifier.validate()` and only
   * calls `notify()` for violated rules, so a rule that passed is reported to
   * the notifier explicitly here. That keeps the success line
   * (`"<id> Exec Succeed"`) in the same batch as the failures.
   */
  private async runRuleChecks(
    networkId: string,
    ns: string,
    rules: NotificationRuleDTO[],
    nodes: DataNode<any>[],
  ): Promise<WebConsoleBatchDTO | undefined> {
    const notifier = this.notifiers.get(networkId);
    const webConsole = this.webConsoles.get(networkId);
    if (!notifier || !webConsole) {
      throw new Error(`Notifiers are not registered for network: ${networkId}`);
    }

    webConsole.reset();
    if (rules.length === 0) return undefined;

    const activeRules = rules.filter((rule) => rule.active !== false);
    const violations = await notifier.validate(
      activeRules as NotificationRule[],
      nodes,
    );
    const violatedRules = new Set(violations.map((violation) => violation.rule));

    for (const rule of activeRules) {
      if (violatedRules.has(rule as NotificationRule)) continue;
      if (!rule.notify?.channels?.includes(webConsole.name)) continue;
      await webConsole.notify(rule as NotificationRule, []);
    }

    const messages = webConsole.drain();
    if (messages.length === 0) return undefined;

    return {
      id: `console-${++this.consoleSeq}`,
      at: new Date().toISOString(),
      title: `Query ${ns} · ${nodes.length} node(s)`,
      messages,
    };
  }

  private requireNetwork(id: string): NetworkDef {
    const def = this.networkDefs.get(id);
    if (!def) {
      throw new Error(`Network not found: ${id}`);
    }
    return def;
  }

  private toLinkNodeDTO(l: LinkDef): LinkNodeDTO {
    return {
      $id: `ln-${l.$from}-${l.$to}`,
      $from: l.$from,
      $to: l.$to,
      expression: {
        $from: l.$fromField,
        $op: l.$op,
        $to: l.$toField,
        $where: [],
      },
    };
  }

  private toDataNodeDTO(dn: DataNode<unknown>): DataNodeDTO {
    // kodo-core >= 0.1.9 records direct DataNode neighbours on `$from` / `$to`,
    // so the wire DTO no longer has to walk the raw query-node path. `$fromQN`
    // is still the only record of whether the startup QueryNode returned this
    // node directly: that entry has no `$fromDN`.
    let fromQuery = false;
    for (const qn of dn.$fromQN) {
      if (!qn?.$fromDN) {
        fromQuery = true;
        break;
      }
    }
    return {
      $ns: dn.$ns,
      $id: dn.$id,
      data: (dn.data ?? {}) as Record<string, unknown>,
      $from: nodeRefs(dn.$from),
      $to: nodeRefs(dn.$to),
      $fromQuery: fromQuery,
    };
  }

  private registerNetwork(def: NetworkDef): void {
    this.networkDefs.set(def.id, def);

    const kodo = new Kodo(def.name, { cache: false });

    const provider = new MemoryProvider();
    def.rows.forEach((r) => provider.add(r.ns, r.data));

    const translator = new NodeTranslator();
    def.links.forEach((l) => {
      translator.link({
        $from: l.$from,
        $to: l.$to,
        expression: {
          $from: l.$fromField,
          $op: l.$op,
          $to: l.$toField,
          $where: [],
        },
      } as LinkNode<any, any>);
    });

    kodo.registerTranslator(translator);
    kodo.registerProvider("*", provider);
    kodo.registerProvider(COUNTRY_CODE_NS, new CountryCodeProvider());

    const webConsole = new WebConsoleNotifier();
    // kodo-core 0.2.0 separated rule evaluation/notification from Kodo:
    // the notifier owns the sinks and `validate()` drives them.
    const notifier = new KodoNotifier();
    notifier.registerNotifier(webConsole);
    this.notifiers.set(def.id, notifier);
    this.webConsoles.set(def.id, webConsole);

    this.kodos.set(def.id, kodo);
  }

  private registerNetworks(): void {
    this.registerNetwork(orderNetwork());
    this.registerNetwork(bookNetwork());
  }
}

/* ---------------------------- sample networks ---------------------------- */

function orderNetwork(): NetworkDef {
  return {
    id: "order-net",
    name: "Order / Payment",
    dataModels: [
      {
        name: "Order",
        fields: [
          { name: "id", type: "string" },
          { name: "logid", type: "string" },
          { name: "operator", type: "string" },
          { name: "countryCode", type: "string" },
        ],
      },
      {
        name: "Payment",
        fields: [
          { name: "id", type: "string" },
          { name: "orderid", type: "string" },
          { name: "amount", type: "number" },
          { name: "operator", type: "string" },
        ],
      },
      {
        name: "PaymentDetail",
        fields: [
          { name: "id", type: "string" },
          { name: "paymentid", type: "string" },
          { name: "amount", type: "number" },
          { name: "desc", type: "string" },
        ],
      },
      {
        name: "OrderOwner",
        fields: [
          { name: "id", type: "string" },
          { name: "orderid", type: "string" },
          { name: "name", type: "string" },
        ],
      },
      {
        name: "CountryCode",
        fields: [
          { name: "code", type: "string" },
          { name: "name", type: "string" },
          { name: "alpha3Code", type: "string", queryable: false },
          { name: "capital", type: "string", queryable: false },
          { name: "region", type: "string", queryable: false },
          { name: "subregion", type: "string", queryable: false },
          { name: "population", type: "number", queryable: false },
          { name: "languages", type: "string[]", queryable: false },
          { name: "currency", type: "string", queryable: false },
          { name: "callingCode", type: "string", queryable: false },
          { name: "flag", type: "string", queryable: false },
        ],
      },
    ],
    rows: [
      { ns: "Order", data: { id: "o1", logid: "111", countryCode: "KW" } },
      { ns: "Order", data: { id: "o2", logid: "shadow", countryCode: "CN" } },
      { ns: "Order", data: { id: "o3", logid: "P12345", operator: "Shadow", countryCode: "SE" } },
      { ns: "Order", data: { id: "o4", logid: "P12345", operator: "Allen", countryCode: "GB" } },
      { ns: "Order", data: { id: "o5", logid: "P20005", countryCode: "KW" } },
      { ns: "Order", data: { id: "o6", logid: "P20006", countryCode: "CN" } },
      { ns: "Order", data: { id: "o7", logid: "P20007", countryCode: "SE" } },
      { ns: "Order", data: { id: "o8", logid: "P20008", countryCode: "GB" } },
      { ns: "Order", data: { id: "o9", logid: "P20009", countryCode: "KW" } },
      { ns: "Order", data: { id: "o10", logid: "P20010", countryCode: "CN" } },
      { ns: "Order", data: { id: "o11", logid: "P20011", countryCode: "SE" } },
      { ns: "Order", data: { id: "o12", logid: "P20012", countryCode: "GB" } },
      { ns: "Order", data: { id: "o13", logid: "P20013", countryCode: "KW" } },
      { ns: "Order", data: { id: "o14", logid: "P20014", countryCode: "CN" } },
      { ns: "Order", data: { id: "o15", logid: "P20015", countryCode: "SE" } },
      { ns: "Order", data: { id: "o16", logid: "P20016", countryCode: "GB" } },
      { ns: "Order", data: { id: "o17", logid: "P20017", countryCode: "KW" } },
      { ns: "Order", data: { id: "o18", logid: "P20018", countryCode: "CN" } },
      { ns: "Order", data: { id: "o19", logid: "P20019", countryCode: "Test" } },
      { ns: "Order", data: { id: "o20", logid: "P20020", countryCode: "Test" } },

      { ns: "Payment", data: { id: "p1-1", orderid: "o1", amount: 500 } },
      { ns: "Payment", data: { id: "p3-1", orderid: "o3", amount: 1300 } },
      { ns: "Payment", data: { id: "p3-2", orderid: "o3", amount: 2500 } },
      { ns: "Payment", data: { id: "p4-1", orderid: "o4", amount: 1100 } },
      { ns: "Payment", data: { id: "p7-1", orderid: "o7", amount: 300 } },
      { ns: "Payment", data: { id: "p7-2", orderid: "o7", amount: 450 } },
      { ns: "Payment", data: { id: "p7-3", orderid: "o7", amount: 600 } },
      { ns: "Payment", data: { id: "p7-4", orderid: "o7", amount: 750 } },
      { ns: "Payment", data: { id: "p7-5", orderid: "o7", amount: 900 } },
      { ns: "Payment", data: { id: "p8-1", orderid: "o8", amount: 1200 } },
      { ns: "Payment", data: { id: "p9-1", orderid: "o9", amount: 800 } },
      { ns: "Payment", data: { id: "p9-2", orderid: "o9", amount: 950 } },
      { ns: "Payment", data: { id: "p10-1", orderid: "o10", amount: 500 } },
      { ns: "Payment", data: { id: "p10-2", orderid: "o10", amount: 700 } },
      { ns: "Payment", data: { id: "p10-3", orderid: "o10", amount: 900 } },
      { ns: "Payment", data: { id: "p11-1", orderid: "o11", amount: 400 } },
      { ns: "Payment", data: { id: "p11-2", orderid: "o11", amount: 500 } },
      { ns: "Payment", data: { id: "p11-3", orderid: "o11", amount: 600 } },
      { ns: "Payment", data: { id: "p11-4", orderid: "o11", amount: 700 } },
      { ns: "Payment", data: { id: "p12-1", orderid: "o12", amount: 200 } },
      { ns: "Payment", data: { id: "p12-2", orderid: "o12", amount: 300 } },
      { ns: "Payment", data: { id: "p12-3", orderid: "o12", amount: 400 } },
      { ns: "Payment", data: { id: "p12-4", orderid: "o12", amount: 500 } },
      { ns: "Payment", data: { id: "p12-5", orderid: "o12", amount: 600 } },
      { ns: "Payment", data: { id: "p14-1", orderid: "o14", amount: 1500 } },
      { ns: "Payment", data: { id: "p15-1", orderid: "o15", amount: 1000 } },
      { ns: "Payment", data: { id: "p15-2", orderid: "o15", amount: 1200 } },
      { ns: "Payment", data: { id: "p16-1", orderid: "o16", amount: 650 } },
      { ns: "Payment", data: { id: "p16-2", orderid: "o16", amount: 750 } },
      { ns: "Payment", data: { id: "p16-3", orderid: "o16", amount: 850 } },
      { ns: "Payment", data: { id: "p17-1", orderid: "o17", amount: 250 } },
      { ns: "Payment", data: { id: "p17-2", orderid: "o17", amount: 350 } },
      { ns: "Payment", data: { id: "p17-3", orderid: "o17", amount: 450 } },
      { ns: "Payment", data: { id: "p17-4", orderid: "o17", amount: 550 } },
      { ns: "Payment", data: { id: "p18-1", orderid: "o18", amount: 100 } },
      { ns: "Payment", data: { id: "p18-2", orderid: "o18", amount: 200 } },
      { ns: "Payment", data: { id: "p18-3", orderid: "o18", amount: 300 } },
      { ns: "Payment", data: { id: "p18-4", orderid: "o18", amount: 400 } },
      { ns: "Payment", data: { id: "p18-5", orderid: "o18", amount: 500 } },
      { ns: "Payment", data: { id: "p19-1", orderid: "o19", amount: 2500 } },
      { ns: "Payment", data: { id: "px-1", orderid: "xxx", amount: 5600 } },
      { ns: "Payment", data: { id: "px-2", orderid: "xxx", amount: 9000 } },

      { ns: "OrderOwner", data: { id: "oo3-1", orderid: "o3", name: "LPSV0001" } },

      { ns: "PaymentDetail", data: { id: "pd3-1", paymentid: "p3-1", amount: 2400, desc: "payment on 2023" } },
      { ns: "PaymentDetail", data: { id: "pd3-2", paymentid: "p3-2", amount: 2800, desc: "payment on 2024" } },
      { ns: "PaymentDetail", data: { id: "pd7-1", paymentid: "p7-1", amount: 300, desc: "payment detail 7-1" } },
      { ns: "PaymentDetail", data: { id: "pd7-2", paymentid: "p7-2", amount: 450, desc: "payment detail 7-2" } },
      { ns: "PaymentDetail", data: { id: "pd7-3", paymentid: "p7-3", amount: 600, desc: "payment detail 7-3" } },
      { ns: "PaymentDetail", data: { id: "pd7-4", paymentid: "p7-4", amount: 750, desc: "payment detail 7-4" } },
      { ns: "PaymentDetail", data: { id: "pd7-5", paymentid: "p7-5", amount: 900, desc: "payment detail 7-5" } },
      { ns: "PaymentDetail", data: { id: "pd8-1", paymentid: "p8-1", amount: 1200, desc: "payment detail 8-1" } },
      { ns: "PaymentDetail", data: { id: "pd9-1", paymentid: "p9-1", amount: 800, desc: "payment detail 9-1" } },
      { ns: "PaymentDetail", data: { id: "pd10-1", paymentid: "p10-1", amount: 500, desc: "payment detail 10-1" } },
      { ns: "PaymentDetail", data: { id: "pd10-2", paymentid: "p10-2", amount: 700, desc: "payment detail 10-2" } },
      { ns: "PaymentDetail", data: { id: "pd11-1", paymentid: "p11-1", amount: 400, desc: "payment detail 11-1" } },
      { ns: "PaymentDetail", data: { id: "pd11-2", paymentid: "p11-2", amount: 500, desc: "payment detail 11-2" } },
      { ns: "PaymentDetail", data: { id: "pd11-3", paymentid: "p11-3", amount: 600, desc: "payment detail 11-3" } },
      { ns: "PaymentDetail", data: { id: "pd11-4", paymentid: "p11-4", amount: 700, desc: "payment detail 11-4" } },
      { ns: "PaymentDetail", data: { id: "pd12-1", paymentid: "p12-1", amount: 200, desc: "payment detail 12-1" } },
      { ns: "PaymentDetail", data: { id: "pd12-2", paymentid: "p12-2", amount: 300, desc: "payment detail 12-2" } },
      { ns: "PaymentDetail", data: { id: "pd15-1", paymentid: "p15-1", amount: 1000, desc: "payment detail 15-1" } },
      { ns: "PaymentDetail", data: { id: "pd15-2", paymentid: "p15-2", amount: 1200, desc: "payment detail 15-2" } },
      { ns: "PaymentDetail", data: { id: "pd16-1", paymentid: "p16-1", amount: 650, desc: "payment detail 16-1" } },
      { ns: "PaymentDetail", data: { id: "pd17-1", paymentid: "p17-1", amount: 250, desc: "payment detail 17-1" } },
      { ns: "PaymentDetail", data: { id: "pd17-2", paymentid: "p17-2", amount: 350, desc: "payment detail 17-2" } },
      { ns: "PaymentDetail", data: { id: "pd17-3", paymentid: "p17-3", amount: 450, desc: "payment detail 17-3" } },
      { ns: "PaymentDetail", data: { id: "pd17-4", paymentid: "p17-4", amount: 550, desc: "payment detail 17-4" } },
      { ns: "PaymentDetail", data: { id: "pd18-1", paymentid: "p18-1", amount: 100, desc: "payment detail 18-1" } },
      { ns: "PaymentDetail", data: { id: "pd18-2", paymentid: "p18-2", amount: 200, desc: "payment detail 18-2" } },
      { ns: "PaymentDetail", data: { id: "pd18-3", paymentid: "p18-3", amount: 300, desc: "payment detail 18-3" } },
      { ns: "PaymentDetail", data: { id: "pd19-1", paymentid: "p19-1", amount: 2500, desc: "payment detail 19-1" } },
    ],
    links: [
      { $from: "Order", $to: "Payment", $fromField: "id", $op: "==", $toField: "orderid" },
      { $from: "Order", $to: "OrderOwner", $fromField: "id", $op: "==", $toField: "orderid" },
      { $from: "Payment", $to: "PaymentDetail", $fromField: "id", $op: "==", $toField: "paymentid" },
      { $from: "Order", $to: "CountryCode", $fromField: "countryCode", $op: "==", $toField: "code" },
    ],
  };
}

function bookNetwork(): NetworkDef {
  return {
    id: "book-net",
    name: "Book / Author",
    dataModels: [
      {
        name: "Book",
        fields: [
          { name: "id", type: "string" },
          { name: "title", type: "string" },
          { name: "authorId", type: "string" },
          { name: "publisherId", type: "string" },
          { name: "price", type: "number" },
        ],
      },
      {
        name: "Author",
        fields: [
          { name: "id", type: "string" },
          { name: "name", type: "string" },
        ],
      },
      {
        name: "Publisher",
        fields: [
          { name: "id", type: "string" },
          { name: "name", type: "string" },
        ],
      },
    ],
    rows: [
      { ns: "Book", data: { id: "b1", title: "Kodo In Action", authorId: "a1", publisherId: "p1", price: 39.9 } },
      { ns: "Book", data: { id: "b2", title: "Graph Theory", authorId: "a2", publisherId: "p1", price: 59.0 } },
      { ns: "Book", data: { id: "b3", title: "Data Networks", authorId: "a1", publisherId: "p2", price: 45.5 } },

      { ns: "Author", data: { id: "a1", name: "Shadow Lei" } },
      { ns: "Author", data: { id: "a2", name: "Alan Turing" } },

      { ns: "Publisher", data: { id: "p1", name: "O'Reilly" } },
      { ns: "Publisher", data: { id: "p2", name: "MIT Press" } },
    ],
    links: [
      { $from: "Book", $to: "Author", $fromField: "authorId", $op: "==", $toField: "id" },
      { $from: "Book", $to: "Publisher", $fromField: "publisherId", $op: "==", $toField: "id" },
    ],
  };
}

