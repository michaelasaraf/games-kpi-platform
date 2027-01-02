"""Loads store revenue into BigQuery before the dbt build: Google Play and App Store sales, AdMob earnings.

These are the money totals the dashboard reports for games whose dbt_project.yml entry says
iap_source: play_reports or ad_revenue_source: admob_api. They cover every game in the developer
and AdMob accounts; dbt picks each game's rows by its package_name.

  Google Play  The estimated sales reports Play writes to the developer account's Cloud Storage
               bucket (sales/salesreport_YYYYMM.zip, updated daily). Needs PLAY_REPORTS_BUCKET
               (gs://pubsite_prod_...) and the service account invited in Play Console with
               "View app information and download bulk reports" and "View financial data".
               Amounts are in the buyer's currency; they are converted to USD with that day's rate.
  App Store    App Store Connect's daily summary sales reports (Sales and Trends API). Needs an
               App Store Connect API key with the Sales and Reports (or Finance) role:
               APPSTORE_KEY_ID, APPSTORE_ISSUER_ID, APPSTORE_PRIVATE_KEY (the .p8 file's text, or
               base64 of it) and APPSTORE_VENDOR_NUMBER. Customer price and proceeds are converted
               to USD with that day's rate. Days are Apple's report days (Pacific Time).
  AdMob        The AdMob API mediation report (every ad source, earnings in USD). The API only
               accepts a user's OAuth sign-in: needs ADMOB_CLIENT_ID, ADMOB_CLIENT_SECRET and
               ADMOB_REFRESH_TOKEN (see docs/setup.md, "Revenue from Google Play and AdMob").
  LevelPlay    Unity LevelPlay's reporting API (every network LevelPlay mediates, revenue in USD), for
               the app keys listed as levelplay_app_keys in dbt_project.yml. Needs
               LEVELPLAY_SECRET_KEY and LEVELPLAY_REFRESH_TOKEN (LevelPlay dashboard > My Account).
               Days are UTC.

A source whose settings are missing is skipped. A failing source is reported and the build goes
on, so the rest of the dashboard still refreshes; the tables keep their last good load.

Usage: python scripts/load_revenue.py   (needs GCP_PROJECT and GCP_KEYFILE, like dbt)
"""
from __future__ import annotations

import csv
import datetime as dt
import gzip
import io
import os
import re
import sys
import time
import traceback
import zipfile

import requests
from google.cloud import bigquery, storage
from google.oauth2 import service_account

PLAY_TABLE = "src_play_sales"
ADMOB_TABLE = "src_admob_daily"
APPSTORE_TABLE = "src_appstore_sales"
APPSTORE_BACKFILL_DAYS = 363  # Apple keeps daily reports for 365 days (counted in Pacific Time); stay inside it.
APPSTORE_LOOKBACK_DAYS = 7
ADMOB_BACKFILL_DAYS = 365
ADMOB_LOOKBACK_DAYS = 7  # AdMob finalises estimated earnings over a few days.
LEVELPLAY_TABLE = "src_levelplay_daily"
LEVELPLAY_BACKFILL_DAYS = 90
LEVELPLAY_LOOKBACK_DAYS = 7  # networks finalise their numbers over a few days

PLAY_SCHEMA = [
    bigquery.SchemaField("report_month", "STRING"),
    bigquery.SchemaField("order_number", "STRING"),
    bigquery.SchemaField("charged_ts", "TIMESTAMP"),
    bigquery.SchemaField("financial_status", "STRING"),
    bigquery.SchemaField("product_type", "STRING"),
    bigquery.SchemaField("package_name", "STRING"),
    bigquery.SchemaField("sku_id", "STRING"),
    bigquery.SchemaField("product_title", "STRING"),
    bigquery.SchemaField("currency", "STRING"),
    bigquery.SchemaField("item_price", "FLOAT"),
    bigquery.SchemaField("taxes", "FLOAT"),
    bigquery.SchemaField("charged_amount", "FLOAT"),
    bigquery.SchemaField("country_code", "STRING"),
    bigquery.SchemaField("usd_rate", "FLOAT", description="units of currency per USD on the charge day"),
    bigquery.SchemaField("item_price_usd", "FLOAT", description="item price (no tax) in USD; negative for refunds"),
    bigquery.SchemaField("loaded_at", "TIMESTAMP"),
]

ADMOB_SCHEMA = [
    bigquery.SchemaField("report_date", "DATE", description="in the AdMob account's time zone"),
    bigquery.SchemaField("app_id", "STRING"),
    bigquery.SchemaField("app_name", "STRING"),
    bigquery.SchemaField("package_name", "STRING"),
    bigquery.SchemaField("platform", "STRING"),
    bigquery.SchemaField("country_code", "STRING"),
    bigquery.SchemaField("ad_format", "STRING"),
    bigquery.SchemaField("ad_source", "STRING"),
    bigquery.SchemaField("earnings_usd", "FLOAT"),
    bigquery.SchemaField("impressions", "INTEGER"),
    bigquery.SchemaField("clicks", "INTEGER"),
    bigquery.SchemaField("loaded_at", "TIMESTAMP"),
]

LEVELPLAY_SCHEMA = [
    bigquery.SchemaField("report_date", "DATE", description="UTC"),
    bigquery.SchemaField("app_key", "STRING", description="LevelPlay app key (levelplay_app_keys in dbt_project.yml)"),
    bigquery.SchemaField("platform", "STRING", description="android | ios"),
    bigquery.SchemaField("country_code", "STRING"),
    bigquery.SchemaField("ad_format", "STRING", description="rewarded | interstitial | banner | offerwall"),
    bigquery.SchemaField("ad_source", "STRING", description="LevelPlay's network name, e.g. unityAds, facebook"),
    bigquery.SchemaField("revenue_usd", "FLOAT"),
    bigquery.SchemaField("impressions", "INTEGER"),
    bigquery.SchemaField("loaded_at", "TIMESTAMP"),
]

APPSTORE_SCHEMA = [
    bigquery.SchemaField("report_date", "DATE", description="Apple's report day (Pacific Time)"),
    bigquery.SchemaField("product_type", "STRING", description="Product Type Identifier: IA1, IAY, ... for in-app purchases; 1, 1F, 7 ... for downloads"),
    bigquery.SchemaField("sku", "STRING"),
    bigquery.SchemaField("parent_sku", "STRING", description="for in-app purchases: the SKU of the app"),
    bigquery.SchemaField("title", "STRING", description="app name, or the product id for in-app purchases"),
    bigquery.SchemaField("apple_id", "STRING", description="Apple Identifier of the row's item (app or in-app purchase)"),
    bigquery.SchemaField("app_apple_id", "STRING", description="Apple id of the app the row belongs to (the App Store id)"),
    bigquery.SchemaField("bundle_id", "STRING", description="bundle id of that app, when the API key may list apps"),
    bigquery.SchemaField("units", "FLOAT", description="negative for refunds"),
    bigquery.SchemaField("customer_price", "FLOAT", description="per unit, with taxes, in customer_currency"),
    bigquery.SchemaField("customer_currency", "STRING"),
    bigquery.SchemaField("proceeds", "FLOAT", description="developer proceeds per unit, in proceeds_currency"),
    bigquery.SchemaField("proceeds_currency", "STRING"),
    bigquery.SchemaField("country_code", "STRING"),
    bigquery.SchemaField("device", "STRING"),
    bigquery.SchemaField("subscription", "STRING"),
    bigquery.SchemaField("promo_code", "STRING"),
    bigquery.SchemaField("gross_usd", "FLOAT", description="units x customer price in USD; negative for refunds"),
    bigquery.SchemaField("net_usd", "FLOAT", description="units x proceeds in USD; negative for refunds"),
    bigquery.SchemaField("loaded_at", "TIMESTAMP"),
]


def log(msg: str) -> None:
    print(f"[load_revenue] {msg}", flush=True)


# --- BigQuery -------------------------------------------------------------------------------


def ensure_table(bq: bigquery.Client, dataset: str, name: str, schema, partition_field: str | None) -> str:
    table_id = f"{bq.project}.{dataset}.{name}"
    table = bigquery.Table(table_id, schema=schema)
    if partition_field:
        table.time_partitioning = bigquery.TimePartitioning(field=partition_field)
    bq.create_table(table, exists_ok=True)
    return table_id


def replace_rows(bq: bigquery.Client, table_id: str, schema, where: str, params, rows: list[dict]) -> None:
    """Deletes the rows matching `where`, then loads `rows` (one load job, no streaming buffer)."""
    bq.query(f"delete from `{table_id}` where {where}", job_config=bigquery.QueryJobConfig(query_parameters=params)).result()
    if rows:
        cfg = bigquery.LoadJobConfig(schema=schema, write_disposition="WRITE_APPEND")
        bq.load_table_from_json(rows, table_id, job_config=cfg).result()


# --- Google Play ----------------------------------------------------------------------------


def number(text: str | None) -> float | None:
    if text is None:
        return None
    t = text.strip().replace(",", "")
    if not t:
        return None
    try:
        return float(t)
    except ValueError:
        return None


class Fx:
    """Daily USD rates for any currency, from the free currency-api dataset (no key)."""

    URLS = (
        "https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@{d}/v1/currencies/usd.min.json",
        "https://{d}.currency-api.pages.dev/v1/currencies/usd.min.json",
    )

    def __init__(self) -> None:
        self.cache: dict[str, dict[str, float]] = {}

    def _day(self, d: str) -> dict[str, float] | None:
        if d not in self.cache:
            rates = None
            for url in self.URLS:
                try:
                    r = requests.get(url.format(d=d), timeout=20)
                    if r.status_code == 200:
                        rates = {k.upper(): float(v) for k, v in r.json()["usd"].items() if v}
                        break
                except (requests.RequestException, ValueError, KeyError):
                    continue
            self.cache[d] = rates  # type: ignore[assignment]
        return self.cache[d]

    def per_usd(self, currency: str, day: dt.date) -> float | None:
        """Units of `currency` per USD on `day`, falling back to the latest published rates."""
        if currency.upper() == "USD":
            return 1.0
        for d in (day.isoformat(), (day - dt.timedelta(days=1)).isoformat(), "latest"):
            rates = self._day(d)
            if rates and rates.get(currency.upper()):
                return rates[currency.upper()]
        return None


REFUND_STATUSES = ("refund", "partial refund", "chargeback", "charged back", "reversed")


def parse_sales_report(month: str, blob_bytes: bytes, fx: Fx, now: str) -> list[dict]:
    with zipfile.ZipFile(io.BytesIO(blob_bytes)) as z:
        name = next(n for n in z.namelist() if n.lower().endswith(".csv"))
        text = z.read(name).decode("utf-8-sig")
    rows = []
    for r in csv.DictReader(io.StringIO(text)):
        ts = r.get("Order Charged Timestamp")
        if ts and ts.strip().isdigit():
            charged = dt.datetime.fromtimestamp(int(ts), dt.timezone.utc)
        else:
            charged = dt.datetime.strptime(r["Order Charged Date"].strip(), "%Y-%m-%d").replace(tzinfo=dt.timezone.utc)
        status = (r.get("Financial Status") or "").strip()
        currency = (r.get("Currency of Sale") or "").strip()
        price = number(r.get("Item Price"))
        rate = fx.per_usd(currency, charged.date()) if currency else None
        price_usd = None
        if price is not None and rate:
            sign = -1 if status.lower() in REFUND_STATUSES else 1
            price_usd = sign * abs(price) / rate
        rows.append({
            "report_month": month,
            "order_number": (r.get("Order Number") or "").strip(),
            "charged_ts": charged.isoformat(),
            "financial_status": status,
            "product_type": (r.get("Product Type") or "").strip(),
            # Play renamed "Product ID" to "Package ID" in newer reports.
            "package_name": (r.get("Package ID") or r.get("Product ID") or "").strip(),
            "sku_id": (r.get("SKU ID") or "").strip(),
            "product_title": (r.get("Product Title") or "").strip(),
            "currency": currency,
            "item_price": price,
            "taxes": number(r.get("Taxes Collected")),
            "charged_amount": number(r.get("Charged Amount")),
            "country_code": (r.get("Country of Buyer") or "").strip().upper() or None,
            "usd_rate": rate,
            "item_price_usd": price_usd,
            "loaded_at": now,
        })
    missing = sum(1 for x in rows if x["item_price_usd"] is None)
    if missing:
        log(f"play {month}: {missing} of {len(rows)} rows have no USD rate or price; they count as 0")
    return rows


def load_play(bq: bigquery.Client, creds, dataset: str, bucket_uri: str) -> None:
    table_id = ensure_table(bq, dataset, PLAY_TABLE, PLAY_SCHEMA, "charged_ts")
    bucket_name = re.sub(r"^gs://", "", bucket_uri).strip("/").split("/")[0]
    gcs = storage.Client(project=bq.project, credentials=creds)
    blobs = {}
    for b in gcs.list_blobs(bucket_name, prefix="sales/"):
        m = re.search(r"salesreport_(\d{6})\.zip$", b.name)
        if m:
            blobs[m.group(1)] = b
    if not blobs:
        log(f"play: no sales/salesreport_*.zip in gs://{bucket_name} yet")
        return
    loaded = [r.m for r in bq.query(f"select max(report_month) as m from `{table_id}`").result()][0]
    # Months loaded before the "Package ID" column fix have rows with no package: re-read them.
    broken = {r.m for r in bq.query(f"select distinct report_month as m from `{table_id}` where package_name = ''").result()}
    # Re-read the last loaded month (Play keeps updating it) and everything after it.
    months = sorted(m for m in blobs if loaded is None or m >= loaded or m in broken)
    fx = Fx()
    now = dt.datetime.now(dt.timezone.utc).isoformat()
    for month in months:
        rows = parse_sales_report(month, blobs[month].download_as_bytes(), fx, now)
        replace_rows(bq, table_id, PLAY_SCHEMA, "report_month = @m",
                     [bigquery.ScalarQueryParameter("m", "STRING", month)], rows)
        log(f"play {month}: {len(rows)} rows")


# --- AdMob ----------------------------------------------------------------------------------

ADMOB_API = "https://admob.googleapis.com/v1"


def admob_session() -> requests.Session:
    r = requests.post("https://oauth2.googleapis.com/token", timeout=30, data={
        "client_id": os.environ["ADMOB_CLIENT_ID"],
        "client_secret": os.environ["ADMOB_CLIENT_SECRET"],
        "refresh_token": os.environ["ADMOB_REFRESH_TOKEN"],
        "grant_type": "refresh_token",
    })
    if r.status_code != 200:
        raise RuntimeError(f"AdMob sign-in failed ({r.status_code}): {r.text[:300]}")
    s = requests.Session()
    s.headers["Authorization"] = f"Bearer {r.json()['access_token']}"
    return s


def ymd(d: dt.date) -> dict:
    return {"year": d.year, "month": d.month, "day": d.day}


def admob_apps(s: requests.Session, account: str) -> dict[str, dict]:
    apps, token = {}, None
    while True:
        r = s.get(f"{ADMOB_API}/{account}/apps", params={"pageSize": 1000, **({"pageToken": token} if token else {})}, timeout=60)
        r.raise_for_status()
        body = r.json()
        for a in body.get("apps", []):
            apps[a["appId"]] = a
        token = body.get("nextPageToken")
        if not token:
            return apps


def load_admob(bq: bigquery.Client, dataset: str) -> None:
    table_id = ensure_table(bq, dataset, ADMOB_TABLE, ADMOB_SCHEMA, "report_date")
    s = admob_session()
    r = s.get(f"{ADMOB_API}/accounts", timeout=60)
    r.raise_for_status()
    accounts = [a["name"] for a in r.json().get("account", [])]
    if not accounts:
        log("admob: the signed-in user has no AdMob account")
        return
    loaded = [x.d for x in bq.query(f"select max(report_date) as d from `{table_id}`").result()][0]
    end = dt.date.today()
    start = end - dt.timedelta(days=ADMOB_LOOKBACK_DAYS if loaded else ADMOB_BACKFILL_DAYS)
    now = dt.datetime.now(dt.timezone.utc).isoformat()
    rows = []
    for account in accounts:
        apps = admob_apps(s, account)
        spec = {"reportSpec": {
            "dateRange": {"startDate": ymd(start), "endDate": ymd(end)},
            "dimensions": ["DATE", "APP", "COUNTRY", "FORMAT", "PLATFORM", "AD_SOURCE"],
            "metrics": ["ESTIMATED_EARNINGS", "IMPRESSIONS", "CLICKS"],
            "localizationSettings": {"currencyCode": "USD"},
        }}
        r = s.post(f"{ADMOB_API}/{account}/mediationReport:generate", json=spec, timeout=300)
        r.raise_for_status()
        for item in r.json():
            row = item.get("row")
            if not row:
                continue
            dims, mets = row["dimensionValues"], row["metricValues"]
            app_id = dims.get("APP", {}).get("value")
            app = apps.get(app_id, {})
            d = dims["DATE"]["value"]
            rows.append({
                "report_date": f"{d[:4]}-{d[4:6]}-{d[6:]}",
                "app_id": app_id,
                "app_name": dims.get("APP", {}).get("displayLabel"),
                "package_name": app.get("linkedAppInfo", {}).get("appStoreId"),
                "platform": (dims.get("PLATFORM", {}).get("value") or app.get("platform") or "").lower() or None,
                "country_code": dims.get("COUNTRY", {}).get("value"),
                "ad_format": (dims.get("FORMAT", {}).get("value") or "").lower() or None,
                "ad_source": dims.get("AD_SOURCE", {}).get("displayLabel") or dims.get("AD_SOURCE", {}).get("value"),
                "earnings_usd": int(mets.get("ESTIMATED_EARNINGS", {}).get("microsValue", 0)) / 1e6,
                "impressions": int(mets.get("IMPRESSIONS", {}).get("integerValue", 0)),
                "clicks": int(mets.get("CLICKS", {}).get("integerValue", 0)),
                "loaded_at": now,
            })
    replace_rows(bq, table_id, ADMOB_SCHEMA, "report_date between @s and @e",
                 [bigquery.ScalarQueryParameter("s", "DATE", start), bigquery.ScalarQueryParameter("e", "DATE", end)], rows)
    log(f"admob {start}..{end}: {len(rows)} rows from {len(accounts)} account(s)")


# --- LevelPlay ------------------------------------------------------------------------------

LEVELPLAY_AUTH = "https://platform.ironsrc.com/partners/publisher/auth"
LEVELPLAY_REPORT = "https://platform.ironsrc.com/levelPlay/reporting/v1"
LEVELPLAY_PAGE = 5000


def levelplay_app_keys() -> list[str]:
    import yaml  # dbt brings pyyaml
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "dbt_project.yml")
    with open(path) as f:
        games = yaml.safe_load(f)["vars"]["games"]
    return sorted({str(k) for g in games for k in (g.get("levelplay_app_keys") or [])})


def levelplay_session() -> requests.Session:
    r = requests.get(LEVELPLAY_AUTH, timeout=30, headers={
        "secretkey": os.environ["LEVELPLAY_SECRET_KEY"],
        "refreshToken": os.environ["LEVELPLAY_REFRESH_TOKEN"],
    })
    if r.status_code != 200:
        raise RuntimeError(f"LevelPlay sign-in failed ({r.status_code}): {r.text[:300]}")
    s = requests.Session()
    s.headers["Authorization"] = "Bearer " + r.text.strip().strip('"')
    return s


def first(row: dict, *names: str):
    for n in names:
        if row.get(n) not in (None, ""):
            return row[n]
    return None


def country_code(v) -> str | None:
    if isinstance(v, dict):  # {"code": "US", "name": "United States"} or similar
        v = first(v, "code", "countryCode", "alpha2", "name")
    return str(v) if v not in (None, "") else None


def levelplay_row(x: dict, app_key: str, now: str) -> dict:
    fmt = (first(x, "adFormat", "adUnits") or "").lower().replace(" ", "_") or None
    return {
        "report_date": str(first(x, "date", "day"))[:10],
        "app_key": app_key,
        "platform": (first(x, "platform") or "").lower() or None,
        "country_code": country_code(first(x, "countryCode", "country", "country_code", "countryName", "geo")),
        "ad_format": {"rewarded_video": "rewarded"}.get(fmt, fmt),
        "ad_source": first(x, "networkName", "adNetwork", "providerName"),
        "revenue_usd": float(first(x, "revenue") or 0),
        "impressions": int(first(x, "impressions") or 0),
        "loaded_at": now,
    }


def levelplay_rows(s: requests.Session, app_key: str, start: dt.date, end: dt.date, now: str) -> list[dict]:
    rows, page = [], 1
    while True:
        r = s.get(LEVELPLAY_REPORT, timeout=120, params={
            "startDate": start.isoformat(), "endDate": end.isoformat(), "appKey": app_key,
            "breakdowns": "date,platform,country,adFormat,adNetwork",
            "metrics": "revenue,impressions",
            "page": page, "resultsPerPage": LEVELPLAY_PAGE,
        })
        if r.status_code != 200:
            raise RuntimeError(f"LevelPlay report for app {app_key} failed ({r.status_code}): {r.text[:300]}")
        body = r.json()
        data = body.get("data", []) if isinstance(body, dict) else body
        if data and page == 1:
            # The docs show no example with the country breakdown: log one row's shape (no money in the keys).
            log(f"levelplay {app_key}: row fields {sorted(data[0])}, country value {data[0].get('country', data[0].get('countryCode'))!r}")
        rows += [levelplay_row(x, app_key, now) for x in data]
        total = body.get("totalResults") if isinstance(body, dict) else None
        if not data or total is None or page * LEVELPLAY_PAGE >= int(total):
            return rows
        page += 1


def load_levelplay(bq: bigquery.Client, dataset: str, app_keys: list[str]) -> None:
    table_id = ensure_table(bq, dataset, LEVELPLAY_TABLE, LEVELPLAY_SCHEMA, "report_date")
    s = levelplay_session()
    end = dt.datetime.now(dt.timezone.utc).date()
    now = dt.datetime.now(dt.timezone.utc).isoformat()
    for app_key in app_keys:
        key = [bigquery.ScalarQueryParameter("k", "STRING", app_key)]
        loaded = [x.d for x in bq.query(f"select max(report_date) as d from `{table_id}` where app_key = @k",
                                        job_config=bigquery.QueryJobConfig(query_parameters=key)).result()][0]
        start = end - dt.timedelta(days=LEVELPLAY_LOOKBACK_DAYS if loaded else LEVELPLAY_BACKFILL_DAYS)
        rows = levelplay_rows(s, app_key, start, end, now)
        replace_rows(bq, table_id, LEVELPLAY_SCHEMA, "app_key = @k and report_date between @s and @e",
                     key + [bigquery.ScalarQueryParameter("s", "DATE", start),
                            bigquery.ScalarQueryParameter("e", "DATE", end)], rows)
        log(f"levelplay {app_key} {start}..{end}: {len(rows)} rows, ${sum(r['revenue_usd'] for r in rows):.2f}")


# --- App Store ------------------------------------------------------------------------------

ASC_API = "https://api.appstoreconnect.apple.com/v1"
ASC_REPORT_VERSIONS = ("1_3", "1_1", "1_0")  # newest first; the API answers 400 to a version it lacks
ASC_IAP_TYPES = ("IA1", "IA1-M", "IA9", "IA9-M", "IAY", "IAY-M", "FI1")


def appstore_private_key() -> str:
    raw = os.environ["APPSTORE_PRIVATE_KEY"].strip()
    if "BEGIN" not in raw:
        import base64
        raw = base64.b64decode(raw).decode()
    return raw.replace("\\n", "\n")


class AppStoreClient:
    """App Store Connect API with a short-lived ES256 token (Apple allows at most 20 minutes)."""

    def __init__(self) -> None:
        import jwt  # PyJWT, only needed when the App Store source is set up
        self._jwt = jwt
        self.key_id = os.environ["APPSTORE_KEY_ID"].strip()
        self.issuer = os.environ["APPSTORE_ISSUER_ID"].strip()
        self.key = appstore_private_key()
        self.vendor = os.environ["APPSTORE_VENDOR_NUMBER"].strip()
        self._token, self._token_at = "", 0.0
        self.version: str | None = None

    def _auth(self) -> dict:
        if time.time() - self._token_at > 15 * 60:
            now = int(time.time())
            self._token = self._jwt.encode(
                {"iss": self.issuer, "iat": now, "exp": now + 19 * 60, "aud": "appstoreconnect-v1"},
                self.key, algorithm="ES256", headers={"kid": self.key_id, "typ": "JWT"})
            self._token_at = time.time()
        return {"Authorization": f"Bearer {self._token}"}

    def get(self, path: str, params: dict, accept: str = "application/json") -> requests.Response:
        for attempt in range(5):
            r = requests.get(f"{ASC_API}/{path}", params=params, timeout=120, headers={**self._auth(), "Accept": accept})
            if r.status_code == 429 or r.status_code >= 500:
                time.sleep(5 * (attempt + 1))
                continue
            return r
        return r

    def apps(self) -> dict[str, dict]:
        """App SKU -> {id, bundle_id}. Optional: a Sales-only key may not list apps."""
        out, params = {}, {"fields[apps]": "bundleId,sku,name", "limit": 200}
        path = "apps"
        while path:
            r = self.get(path, params)
            if r.status_code != 200:
                log(f"appstore: could not list apps ({r.status_code}); matching by App Store id only")
                return out
            body = r.json()
            for a in body.get("data", []):
                attrs = a.get("attributes", {})
                if attrs.get("sku"):
                    out[attrs["sku"]] = {"id": a["id"], "bundle_id": attrs.get("bundleId")}
            nxt = body.get("links", {}).get("next")
            path, params = (nxt.split(f"{ASC_API}/", 1)[1], {}) if nxt else ("", {})
        return out

    def daily_sales(self, day: dt.date) -> str | None:
        """The day's summary sales report as TSV text, or None when Apple has none (no sales, or not out yet)."""
        versions = [self.version] if self.version else list(ASC_REPORT_VERSIONS)
        for v in versions:
            r = self.get("salesReports", {
                "filter[frequency]": "DAILY",
                "filter[reportType]": "SALES",
                "filter[reportSubType]": "SUMMARY",
                "filter[vendorNumber]": self.vendor,
                "filter[reportDate]": day.isoformat(),
                "filter[version]": v,
            }, accept="application/a-gzip")
            if r.status_code == 200:
                self.version = v
                body = r.content
                return (gzip.decompress(body) if body[:2] == b"\x1f\x8b" else body).decode("utf-8-sig")
            if r.status_code == 404:
                self.version = v
                return None
            if r.status_code == 410:  # older than Apple keeps (365 days): nothing to load
                return None
            if r.status_code == 400 and not self.version and v != versions[-1]:
                continue
            raise RuntimeError(f"App Store sales report {day} failed ({r.status_code}): {r.text[:300]}")
        return None


def parse_appstore_report(day: dt.date, text: str, fx: Fx, now: str) -> list[dict]:
    rows = []
    for r in csv.DictReader(io.StringIO(text), delimiter="\t"):
        def col(*names: str) -> str:
            for n in names:
                if r.get(n) is not None:
                    return r[n].strip()
            return ""
        ptype = col("Product Type Identifier")
        if not ptype:
            continue
        units = number(col("Units")) or 0.0
        price = number(col("Customer Price")) or 0.0
        proceeds = number(col("Developer Proceeds", "Developer Proceeds (per unit)")) or 0.0
        ccur, pcur = col("Customer Currency"), col("Currency of Proceeds")
        # Refunds have negative units (and sometimes a negative price too): book them negative once.
        sign = -1 if units < 0 or price < 0 else 1
        crate = fx.per_usd(ccur, day) if ccur else None
        prate = fx.per_usd(pcur, day) if pcur else None
        gross = sign * abs(units) * abs(price) / crate if crate else (0.0 if price == 0 else None)
        net = sign * abs(units) * abs(proceeds) / prate if prate else (0.0 if proceeds == 0 else None)
        begin = col("Begin Date")
        try:
            rdate = dt.datetime.strptime(begin, "%m/%d/%Y").date() if begin else day
        except ValueError:
            rdate = day
        rows.append({
            "report_date": rdate.isoformat(),
            "product_type": ptype,
            "sku": col("SKU"),
            "parent_sku": col("Parent Identifier"),
            "title": col("Title"),
            "apple_id": col("Apple Identifier"),
            "app_apple_id": None,
            "bundle_id": None,
            "units": units,
            "customer_price": price,
            "customer_currency": ccur,
            "proceeds": proceeds,
            "proceeds_currency": pcur,
            "country_code": col("Country Code").upper() or None,
            "device": col("Device") or None,
            "subscription": col("Subscription") or None,
            "promo_code": col("Promo Code") or None,
            "gross_usd": gross,
            "net_usd": net,
            "loaded_at": now,
        })
    return rows


def is_iap(product_type: str) -> bool:
    return product_type in ASC_IAP_TYPES or product_type.startswith("IA")


def resolve_apps(rows: list[dict], apps: dict[str, dict]) -> None:
    """Fills app_apple_id / bundle_id. In-app purchase rows name their app only by its SKU (Parent
    Identifier); app rows carry the app's own Apple id, which maps SKU -> App Store id."""
    sku_to_id = {sku: a["id"] for sku, a in apps.items()}
    for r in rows:
        if not is_iap(r["product_type"]) and r["sku"] and r["apple_id"]:
            sku_to_id.setdefault(r["sku"], r["apple_id"])
    id_to_bundle = {a["id"]: a.get("bundle_id") for a in apps.values()}
    for r in rows:
        app_id = sku_to_id.get(r["parent_sku"]) if is_iap(r["product_type"]) else (r["apple_id"] or sku_to_id.get(r["sku"]))
        r["app_apple_id"] = app_id
        r["bundle_id"] = id_to_bundle.get(app_id) if app_id else None


def load_appstore(bq: bigquery.Client, dataset: str) -> None:
    table_id = ensure_table(bq, dataset, APPSTORE_TABLE, APPSTORE_SCHEMA, "report_date")
    client = AppStoreClient()
    apps = client.apps()
    # SKU -> App Store id from earlier loads, for days whose report has purchases but no download row.
    for x in bq.query(f"""select sku, any_value(apple_id) as id, any_value(bundle_id) as b from `{table_id}`
                          where not starts_with(product_type, 'IA') and product_type != 'FI1'
                            and sku != '' and apple_id != '' group by sku""").result():
        apps.setdefault(x.sku, {"id": x.id, "bundle_id": x.b})
    loaded = [x.d for x in bq.query(f"select max(report_date) as d from `{table_id}`").result()][0]
    end = dt.date.today() - dt.timedelta(days=1)
    start = end - dt.timedelta(days=APPSTORE_LOOKBACK_DAYS if loaded else APPSTORE_BACKFILL_DAYS)
    fx = Fx()
    now = dt.datetime.now(dt.timezone.utc).isoformat()
    rows: list[dict] = []
    day, days_with_data = start, 0
    while day <= end:
        text = client.daily_sales(day)
        if text:
            got = parse_appstore_report(day, text, fx, now)
            days_with_data += 1 if got else 0
            rows.extend(got)
        day += dt.timedelta(days=1)
    resolve_apps(rows, apps)
    unmatched = sum(1 for r in rows if is_iap(r["product_type"]) and not r["app_apple_id"])
    if unmatched:
        log(f"appstore: {unmatched} in-app purchase rows name an app SKU with no known App Store id")
    missing = sum(1 for r in rows if r["gross_usd"] is None or r["net_usd"] is None)
    if missing:
        log(f"appstore: {missing} of {len(rows)} rows have no USD rate; they count as 0")
    replace_rows(bq, table_id, APPSTORE_SCHEMA, "report_date between @s and @e",
                 [bigquery.ScalarQueryParameter("s", "DATE", start), bigquery.ScalarQueryParameter("e", "DATE", end)], rows)
    iap = sum((r["gross_usd"] or 0) for r in rows if is_iap(r["product_type"]))
    log(f"appstore {start}..{end}: {len(rows)} rows on {days_with_data} day(s), in-app gross ${iap:,.2f} (report version {client.version})")


# --- main -----------------------------------------------------------------------------------


def main() -> int:
    project = os.environ["GCP_PROJECT"]
    dataset = os.environ.get("BQ_DATASET", "games_kpi")
    location = os.environ.get("BQ_LOCATION", "US")
    keyfile = os.environ.get("GCP_KEYFILE", "/tmp/gcp-sa.json")
    creds = service_account.Credentials.from_service_account_file(
        keyfile, scopes=["https://www.googleapis.com/auth/cloud-platform"])
    bq = bigquery.Client(project=project, credentials=creds, location=location)
    bq.create_dataset(bigquery.Dataset(f"{project}.{dataset}"), exists_ok=True)
    # The tables always exist, so the dbt models compile before either source is set up.
    ensure_table(bq, dataset, PLAY_TABLE, PLAY_SCHEMA, "charged_ts")
    ensure_table(bq, dataset, ADMOB_TABLE, ADMOB_SCHEMA, "report_date")
    ensure_table(bq, dataset, APPSTORE_TABLE, APPSTORE_SCHEMA, "report_date")
    ensure_table(bq, dataset, LEVELPLAY_TABLE, LEVELPLAY_SCHEMA, "report_date")

    failed = False
    if os.environ.get("PLAY_REPORTS_BUCKET"):
        try:
            load_play(bq, creds, dataset, os.environ["PLAY_REPORTS_BUCKET"])
        except Exception:  # noqa: BLE001 - keep the build going, report loudly
            failed = True
            log("play: FAILED\n" + traceback.format_exc())
    else:
        log("play: skipped, PLAY_REPORTS_BUCKET is not set")
    if all(os.environ.get(k) for k in ("ADMOB_CLIENT_ID", "ADMOB_CLIENT_SECRET", "ADMOB_REFRESH_TOKEN")):
        try:
            load_admob(bq, dataset)
        except Exception:  # noqa: BLE001
            failed = True
            log("admob: FAILED\n" + traceback.format_exc())
    else:
        log("admob: skipped, ADMOB_CLIENT_ID / ADMOB_CLIENT_SECRET / ADMOB_REFRESH_TOKEN are not set")
    lp_keys = levelplay_app_keys()
    if not lp_keys:
        log("levelplay: skipped, no game lists levelplay_app_keys")
    elif all(os.environ.get(k) for k in ("LEVELPLAY_SECRET_KEY", "LEVELPLAY_REFRESH_TOKEN")):
        try:
            load_levelplay(bq, dataset, lp_keys)
        except Exception:  # noqa: BLE001
            failed = True
            log("levelplay: FAILED\n" + traceback.format_exc())
    else:
        log("levelplay: skipped, LEVELPLAY_SECRET_KEY / LEVELPLAY_REFRESH_TOKEN are not set")
    asc_keys = ("APPSTORE_KEY_ID", "APPSTORE_ISSUER_ID", "APPSTORE_PRIVATE_KEY", "APPSTORE_VENDOR_NUMBER")
    if all(os.environ.get(k) for k in asc_keys):
        try:
            load_appstore(bq, dataset)
        except Exception:  # noqa: BLE001
            failed = True
            log("appstore: FAILED\n" + traceback.format_exc())
    else:
        log("appstore: skipped, " + " / ".join(asc_keys) + " are not set")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
