import {
  DataNode,
  type IDataProvider,
  type Kodo,
  type QueryExpression,
  type QueryNode,
} from "kodo-core";

export const COUNTRY_CODE_NS = "CountryCode";
export const COUNTRIES_API_BASE = "https://countries-api.davegarvey.workers.dev";

// The API returns both a country object and its flag icon. Field names mirror
// the JSON payload; `flag` holds the icon fetched from the dedicated endpoint.
export type CountryCodeData = Record<string, unknown> & {
  code?: string;
  flag?: string;
};

/**
 * `CountryCode` data provider backed by the public HTTPS/JSON country API.
 *
 * The link `Order.countryCode == CountryCode.code` translates into a query
 * expression on `code` (or `id`), e.g. `{ code: { $op: "==", $val: "KW" } }`.
 * For each requested code the provider fetches:
 *   - `/countries/{code}`      -> country JSON
 *   - `/countries/{code}/flag` -> flag icon text (emoji)
 * and merges the icon into the node's `flag` field.
 */
export class CountryCodeProvider implements IDataProvider {
  kodo!: Kodo;

  /** Cache (including in-flight requests) per country code. */
  private readonly cache = new Map<string, Promise<CountryCodeData | null>>();

  async lookup<T>(node: QueryNode<T>): Promise<DataNode<any>[]> {
    const codes = requestedCodes(node.expression);
    if (codes.length === 0) return [];

    const limit = this.kodo?.opt.limit ?? 10;
    const selected = limit > 0 ? codes.slice(0, limit) : codes;
    const records = await Promise.all(selected.map((code) => this.getCountry(code)));

    const nodes: DataNode<any>[] = [];
    records.forEach((data, index) => {
      if (!data) return;
      const dn = new DataNode<any>();
      dn.$ns = COUNTRY_CODE_NS;
      dn.$id = typeof data.code === "string" && data.code ? data.code : selected[index];
      dn.data = data;
      nodes.push(dn);
    });
    return nodes;
  }

  private getCountry(code: string): Promise<CountryCodeData | null> {
    const key = code.trim().toUpperCase();
    const cached = this.cache.get(key);
    if (cached) return cached;

    const pending = this.fetchCountry(key).catch((error) => {
      // Let a later query retry a transient network/HTTP failure.
      this.cache.delete(key);
      throw error;
    });
    this.cache.set(key, pending);
    return pending;
  }

  private async fetchCountry(code: string): Promise<CountryCodeData | null> {
    const url = `${COUNTRIES_API_BASE}/countries/${encodeURIComponent(code)}`;
    const [countryRes, flag] = await Promise.all([
      fetch(url),
      this.fetchFlag(`${url}/flag`),
    ]);

    if (countryRes.status === 404) return null;
    if (!countryRes.ok) {
      throw new Error(`CountryCode provider: GET ${url} failed (${countryRes.status})`);
    }

    const json = (await countryRes.json()) as CountryCodeData;
    const jsonFlag = typeof json.flag === "string" ? json.flag : "";
    return {
      ...json,
      code: typeof json.code === "string" && json.code ? json.code : code,
      flag: flag || jsonFlag,
    };
  }

  private async fetchFlag(url: string): Promise<string> {
    try {
      const res = await fetch(url);
      if (!res.ok) return "";
      return (await res.text()).trim();
    } catch {
      return "";
    }
  }
}

/** Pull the requested country codes out of the translated query expression. */
function requestedCodes(expression: QueryExpression<any> | undefined): string[] {
  const codes: string[] = [];

  const collectValues = (value: unknown) => {
    if (typeof value === "string") {
      codes.push(value);
    } else if (Array.isArray(value)) {
      value.forEach(collectValues);
    }
  };

  const visit = (exp: QueryExpression<any> | undefined) => {
    if (!exp || typeof exp === "function") return;

    for (const key of ["code", "id"]) {
      if (!(key in exp)) continue;
      const constraint = (exp as Record<string, unknown>)[key];
      if (typeof constraint === "string") {
        collectValues(constraint);
      } else if (constraint && typeof constraint === "object") {
        const { $op, $val } = constraint as { $op?: string; $val?: unknown };
        if (!$op || $op === "==" || $op === "===" || $op === "IN") {
          collectValues($val);
        }
      }
    }

    const where = (exp as { $where?: QueryExpression<any>[] }).$where;
    if (Array.isArray(where)) where.forEach(visit);
  };

  visit(expression);

  return Array.from(
    new Set(
      codes
        .map((code) => code.trim().toUpperCase())
        .filter((code) => code.length > 0),
    ),
  );
}
