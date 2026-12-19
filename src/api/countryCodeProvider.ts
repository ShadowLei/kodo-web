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

interface CountryConstraints {
  codes: string[];
  names: string[];
}

/**
 * `CountryCode` data provider backed by the public HTTPS/JSON country API.
 *
 * Supported query constraints:
 *   - `code` / `id` (`==`, `===`, `IN`) -> `/countries/{code}`
 *   - `name` (`==`, `===`, `IN`)        -> `/search?q={name}` (search matches
 *     full or partial country names, e.g. `Kuwait` or `Swed`)
 *
 * The link `Order.countryCode == CountryCode.code` translates into a query
 * expression on `code`, e.g. `{ code: { $op: "==", $val: "KW" } }`. Every
 * returned node also fetches `/countries/{code}/flag` and stores the icon in
 * its `flag` field.
 */
export class CountryCodeProvider implements IDataProvider {
  kodo!: Kodo;

  /** Cache (including in-flight requests) per country code. */
  private readonly countryCache = new Map<string, Promise<CountryCodeData | null>>();
  /** Cache search results per lowercase query string. */
  private readonly searchCache = new Map<string, Promise<CountryCodeData[]>>();
  /** Cache flag endpoint responses per country code. */
  private readonly flagCache = new Map<string, Promise<string>>();

  async lookup<T>(node: QueryNode<T>): Promise<DataNode<any>[]> {
    const { codes, names } = constraintsFrom(node.expression);
    if (codes.length === 0 && names.length === 0) return [];

    const limit = this.kodo?.opt.limit ?? 10;
    const records = await this.resolve(codes, names, limit);

    const nodes: DataNode<any>[] = [];
    for (const data of records) {
      const dn = new DataNode<any>();
      dn.$ns = COUNTRY_CODE_NS;
      dn.$id =
        typeof data.code === "string" && data.code ? data.code : String(data.name ?? "");
      dn.data = data;
      nodes.push(dn);
    }
    return nodes;
  }

  private async resolve(
    codes: string[],
    names: string[],
    limit: number,
  ): Promise<CountryCodeData[]> {
    if (names.length > 0) {
      const lists = await Promise.all(names.map((name) => this.searchCountries(name)));
      const byCode = new Map<string, CountryCodeData>();
      for (const record of lists.flat()) {
        const code = typeof record.code === "string" ? record.code.toUpperCase() : "";
        if (code) byCode.set(code, record);
      }
      // A query may constrain both code and name (expressions are ANDed).
      const codeFilter = codes.length > 0 ? new Set(codes) : null;
      const matched = Array.from(byCode.keys()).filter(
        (code) => !codeFilter || codeFilter.has(code),
      );
      const selected = limit > 0 ? matched.slice(0, limit) : matched;
      return Promise.all(selected.map((code) => this.withFlag(byCode.get(code)!)));
    }

    const selected = limit > 0 ? codes.slice(0, limit) : codes;
    const records = await Promise.all(selected.map((code) => this.getCountry(code)));
    return records.filter((record): record is CountryCodeData => record !== null);
  }

  private getCountry(code: string): Promise<CountryCodeData | null> {
    const key = code.trim().toUpperCase();
    const cached = this.countryCache.get(key);
    if (cached) return cached;

    const pending = this.fetchCountry(key).catch((error) => {
      // Let a later query retry a transient network/HTTP failure.
      this.countryCache.delete(key);
      throw error;
    });
    this.countryCache.set(key, pending);
    return pending;
  }

  private async fetchCountry(code: string): Promise<CountryCodeData | null> {
    const url = `${COUNTRIES_API_BASE}/countries/${encodeURIComponent(code)}`;
    const [countryRes, flag] = await Promise.all([
      fetch(url),
      this.getFlag(code),
    ]);

    if (countryRes.status === 404) return null;
    if (!countryRes.ok) {
      throw new Error(`CountryCode provider: GET ${url} failed (${countryRes.status})`);
    }

    const json = (await countryRes.json()) as CountryCodeData;
    return this.mergeFlag(json, code, flag);
  }

  private searchCountries(name: string): Promise<CountryCodeData[]> {
    const query = name.trim();
    const key = query.toLowerCase();
    const cached = this.searchCache.get(key);
    if (cached) return cached;

    const pending = this.fetchSearch(query).catch((error) => {
      this.searchCache.delete(key);
      throw error;
    });
    this.searchCache.set(key, pending);
    return pending;
  }

  private async fetchSearch(query: string): Promise<CountryCodeData[]> {
    const url = `${COUNTRIES_API_BASE}/search?q=${encodeURIComponent(query)}`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`CountryCode provider: GET ${url} failed (${res.status})`);
    }

    const body = (await res.json()) as { results?: CountryCodeData[] };
    return Array.isArray(body.results) ? body.results : [];
  }

  private async withFlag(record: CountryCodeData): Promise<CountryCodeData> {
    const code =
      typeof record.code === "string" && record.code ? record.code.toUpperCase() : "";
    if (!code) return record;
    const flag = await this.getFlag(code);
    return this.mergeFlag(record, code, flag);
  }

  private mergeFlag(record: CountryCodeData, code: string, flag: string): CountryCodeData {
    const fallback = typeof record.flag === "string" ? record.flag : "";
    return {
      ...record,
      code: typeof record.code === "string" && record.code ? record.code : code,
      flag: flag || fallback,
    };
  }

  private getFlag(code: string): Promise<string> {
    const key = code.trim().toUpperCase();
    const cached = this.flagCache.get(key);
    if (cached) return cached;

    const pending = this.fetchFlag(
      `${COUNTRIES_API_BASE}/countries/${encodeURIComponent(key)}/flag`,
    );
    this.flagCache.set(key, pending);
    return pending;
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

/** Pull the requested country codes and names out of the translated query. */
function constraintsFrom(expression: QueryExpression<any> | undefined): CountryConstraints {
  const codes: string[] = [];
  const names: string[] = [];

  const collectValues = (value: unknown, out: string[]) => {
    if (typeof value === "string") {
      out.push(value);
    } else if (Array.isArray(value)) {
      value.forEach((item) => collectValues(item, out));
    }
  };

  const visit = (exp: QueryExpression<any> | undefined) => {
    if (!exp || typeof exp === "function") return;

    for (const key of ["code", "id", "name"]) {
      if (!(key in exp)) continue;
      const out = key === "name" ? names : codes;
      const constraint = (exp as Record<string, unknown>)[key];
      if (typeof constraint === "string") {
        collectValues(constraint, out);
      } else if (constraint && typeof constraint === "object") {
        const { $op, $val } = constraint as { $op?: string; $val?: unknown };
        if (!$op || $op === "==" || $op === "===" || $op === "IN") {
          collectValues($val, out);
        }
      }
    }

    const where = (exp as { $where?: QueryExpression<any>[] }).$where;
    if (Array.isArray(where)) where.forEach(visit);
  };

  visit(expression);

  const normalize = (values: string[], upper: boolean) =>
    Array.from(
      new Set(
        values
          .map((value) => value.trim())
          .filter((value) => value.length > 0)
          .map((value) => (upper ? value.toUpperCase() : value)),
      ),
    );

  return { codes: normalize(codes, true), names: normalize(names, false) };
}
