import asyncio
import json
import re
import time
from datetime import datetime
from pathlib import Path

import aiohttp
from lxml import html  # For XPath support

from app.checks.alert_state import load_state, save_state, state_path
from app.checks.base import BaseChecker, register_checker
from app.checks.criteria_util import eval_keywords_rule, normalize_content_criteria
from app.core.models.check_result import CheckResult
from app.enums.change_type import ChangeType
from app.enums.check_type import CheckType
from app.enums.criteria_type import CriteriaType as ContentCheckType
from app.enums.status_type import MessagePrefix as mp
from app.enums.status_type import Status

from .base import API_HEADERS, get_github_headers, is_github_url


def _json_value_text(value) -> str:
    """Text form of a JSON value inside a change key.

    None (JSON null) must never become the text "None": that is a valid-looking,
    non-empty key which later shows up as a bogus change in notifications.
    Containers and null use JSON syntax ("null"); everything else uses str().
    """
    if value is None or isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False, sort_keys=True)
    return str(value)


@register_checker(CheckType.CONTENT_MATCH.value)
# @register_checker("CONTENT_MATCH")
class ContentChecker(BaseChecker):
    """
    Content checker
    Supports:
    - Keyword containment checks (supports multiple values)
    - Regular expression matching
    - XPath content extraction checks
    Useful for monitoring scenarios such as whether a data center page is online
    """

    def __init__(self):
        super().__init__()

    STATE_DIR = Path("/var/tmp/content_check")
    STATE_DIR.mkdir(parents=True, exist_ok=True)

    async def check(
        self,
        session: aiohttp.ClientSession,
        item: dict,
        in_dnd: bool = False,
        in_maintenance: bool = False,
    ) -> CheckResult | None:
        """
        Check whether the content of a single URL matches the expected criteria.
        """
        try:
            last_change_time = None

            url = item.get("url")
            name = item.get("name") or item.get("proxy_name") or url or "unknown"
            last_change_key = item.get("last_change_key") or ""

            # self.log.debug(f"last_change_key = {last_change_key}")

            if not url:
                # Was status="TBFixed" — a literal string, not a Status
                # member. Harmless while nothing read it as a real status;
                # level_for_status() now does for every result reaching
                # the Watcher, so it has to be a real Status. ABNORMAL is
                # the correct call here: a target with no URL configured
                # is a real misconfiguration, not a transient probe
                # failure — but never worth notifying about (no target to
                # name in the alert), hence triggered stays False.
                return CheckResult(triggered=False, status=Status.ABNORMAL)

            display_name = f"{name} : {url}"

            criteria_type, criteria, crit_err = normalize_content_criteria(item)
            if crit_err or not criteria_type or not criteria:
                self.log.error(
                    "Invalid criteria settings for %s: %s (type=%s rules=%s)",
                    name,
                    crit_err,
                    criteria_type,
                    criteria,
                )
                return CheckResult(triggered=False, status=Status.ABNORMAL)

            state_file = state_path(self.STATE_DIR, item)
            state = load_state(state_file)

            start = time.time()

            # ==================== Run checks ====================
            success = False
            content = None
            check_result_msg = ""
            change_key = ""
            change_method = item.get("last_change_method") or ChangeType.UNKNOWN
            # ms for the attempt that actually succeeded — never a sum
            # across attempts, never counting the sleep between retries.
            # _fetch_and_check can't distinguish "got a response but
            # criteria didn't match" from "request failed outright" from
            # its return alone (both look like content=None here), so
            # every non-success is treated the same way: if every attempt
            # failed, there is no successful-attempt duration to report.
            elapsed_ms = None

            for attempt in range(1, self.RETRY_COUNT + 1):
                t0 = time.time()
                try:
                    content, check_result_msg, change_key = await self._fetch_and_check(
                        session, url, item, criteria_type, criteria
                    )
                    if content is not None:
                        success = True
                        elapsed_ms = int((time.time() - t0) * 1000)
                        break
                except Exception as e:
                    self.log.warning(f"Attempt {attempt} failed for {display_name}: {e}")

                if attempt < self.RETRY_COUNT:
                    await asyncio.sleep(self.RETRY_DELAY)

            # response_time_ms (elapsed_ms, possibly None) is passed to
            # post_status() explicitly below rather than left for
            # post_status to recompute from `start`, which would otherwise
            # fold in every failed attempt's time, every retry-delay
            # sleep, AND any notification send after this point — none of
            # which reflect the target's own speed.
            previous_change_key = (last_change_key or "").strip() if last_change_key else ""
            has_previous_change_key = bool(previous_change_key)

            extracted = change_key
            if extracted is not None and not isinstance(extracted, str):
                extracted = str(extracted)
            if isinstance(extracted, str):
                extracted = extracted.strip()
            if not extracted:
                extracted = None

            if extracted is None:
                change_key = None
                key_changed = False
            else:
                change_key = extracted
                key_changed = (not has_previous_change_key) or (previous_change_key != change_key)

            # triggered + data below is the whole notification decision
            # now — see the matching comment in tcp_port.py's check() for
            # the full explanation of this pattern. The title text here
            # intentionally has no MSG_TITLE prefix, matching what the
            # removed _notify_recovery/_notify_content_issue methods sent
            # — this checker's notification shape predates the shared
            # MSG_TITLE convention used elsewhere, and this refactor is
            # about routing, not about changing what people receive.
            triggered = False
            title = None
            content = None

            if success:
                status = Status.NORMAL
                msg = f"{mp.MSG_NORMAL}Check passed ({check_result_msg}, {elapsed_ms / 1000:.2f}s)"

                # on_success() also resets alert_count, which this checker never
                # did: the alert budget leaked across incidents and ran out for good.
                if self.on_success(state, item, in_dnd, in_maintenance):
                    triggered = True
                    title = "Content Check Recovered"
                    content = (
                        f"[{display_name}] has recovered successfully.\n"
                        f"Recovered after {state['recovered_after']} consecutive failures."
                    )
            else:
                status = Status.ABNORMAL
                msg = f"{mp.MSG_ABNORMAL}Check failed: {check_result_msg or 'Unable to fetch content or criteria not satisfied'}"

                if self.on_failure(state, item, in_dnd, in_maintenance):
                    triggered = True
                    title = "Content Check Failed"
                    content = (
                        f"[{display_name}] content check failed.\n"
                        f"Failure count: {state['fail_count']}\n"
                        f"Alert count: {state['alert_count']}\n"
                        f"Reason: {check_result_msg}"
                    )
                else:
                    self.log.info(f"Failed but alert suppressed - {display_name}")

            if key_changed and has_previous_change_key and extracted is not None:
                last_change_time = datetime.now(self.TZ).isoformat()
                self.log.debug("KEY changed: %s -> %s", previous_change_key, change_key)

            # ==================== Save state & report ====================
            save_state(state_file, state)

            await self.post_status(
                session,
                item,
                getattr(status, "value", status),
                msg,
                start,
                change_method=change_method,
                change_key=change_key,
                last_change_time=last_change_time,
                response_time_ms=elapsed_ms,
            )

            return CheckResult(
                # Was status=success (a bool, not a Status member) before
                # this refactor — same class of bug as the "TBFixed"
                # returns above, same fix.
                triggered=triggered,
                status=status,
                event="content_match",
                message=msg,
                data={"title": title, "content": content},
            )
        except Exception as e:
            self.log.error(
                f"ContentChecker.check unexpected error for item={item}: {e}", exc_info=True
            )
            # Was status=success here too — `success` may not even be
            # bound yet if the exception happened before that assignment
            # (e.g. inside normalize_content_criteria), which would have
            # raised a NameError from inside this except block instead of
            # returning a result. Status.ABNORMAL is always safe: an
            # unhandled exception is unambiguously a failed check.
            return CheckResult(triggered=False, status=Status.ABNORMAL)

    async def _fetch_and_check(
        self,
        session: aiohttp.ClientSession,
        url: str,
        item: dict,
        criteria_type=None,
        criteria=None,
    ) -> tuple[str | None, str]:
        """Fetch content and perform multiple checks - only supports a criteria list."""

        headers = API_HEADERS.copy()

        # if criteria_type == ContentCheckType.JSON and item.get("last_change_method") == ChangeType.CHANGE_DETECTION:
        if is_github_url(url):
            self.log.debug(f"GitHub URL detected, using GitHub API headers for {url}")
            headers = get_github_headers()

        last_change_key = item.get("last_change_key")

        async with session.get(
            url,
            headers=headers,
            timeout=aiohttp.ClientTimeout(total=self.TIMEOUT),
            # timeout=timeout,
            allow_redirects=True,
            proxy=self.resolve_proxy(item),
        ) as resp:
            # self.log.debug(
            #     f"HTTP response: {resp.status}, url={resp.url}, headers={dict(resp.headers)}"
            # )

            # if resp.status != 200:
            #     return None, f"HTTP {resp.status}", last_change_key
            if resp.status != 200:
                text = await resp.text()
                self.log.error(f"HTTP error {resp.status}, body={text[:2000]}, url={resp.url}")
                raise RuntimeError(f"HTTP {resp.status} while fetching {url}")
            text = await resp.text()

            if criteria and isinstance(criteria, list) and criteria_type:
                return await self._check_multiple_criteria(text, criteria_type, criteria, item)

            return None, "Configuration error: no valid criteria list found", last_change_key

    async def _check_multiple_criteria(
        self, text: str, criteria_type, criteria: list, item: dict
    ) -> tuple[str | None, str]:
        """General multi-condition check."""
        results = []
        all_passed = True
        expected = None
        last_change_key = item.get("last_change_key") or ""

        # self.log.debug(f"Checking multiple criteria of type '{criteria_type}' for item '{item.get('name', 'NoName')}'")

        for crit in criteria:
            cname = crit.get("name", "Unnamed")
            # self.log.debug(f"Checking criteria '{cname}' of type '{criteria_type}'")
            if criteria_type == ContentCheckType.XPATH:
                xpath = crit.get("xpath")
                expected = crit.get("expected")
                passed, detail = self._check_single_xpath(text, xpath, expected)
                msg = detail if passed else f"No match ({detail})"
                # self.log.debug(f"detail or expected in XPATH:{detail}")
                expected = detail

            elif criteria_type == ContentCheckType.KEYWORDS:
                passed, msg, expected = eval_keywords_rule(text, crit)

            elif criteria_type == ContentCheckType.REGEX:
                pattern = crit.get("regex") or crit.get("pattern")
                expected = crit.get("keyword") or crit.get("value") or crit.get("expected")

                if pattern:
                    matches = re.findall(pattern, text, re.IGNORECASE | re.DOTALL)
                    passed = bool(matches)
                    if not expected:
                        # 没有预设 expected 时, 把所有匹配结果按行赋值
                        expected = "\n".join(matches) if matches else None
                else:
                    matches = []
                    passed = False

                msg = "Regex matched successfully" if passed else "Regex match failed"
                if passed:
                    self.log.debug(f"REGEX matched value: {expected}")
            elif criteria_type == ContentCheckType.JSON:
                # self.log.debug(
                #     f"JSON raw text type={type(text).__name__}, "
                #     f"len={len(text) if hasattr(text, '__len__') else 'N/A'}"
                # )
                # self.log.debug(f"JSON raw text head: {str(text)[:300]!r}")

                # Accept several key names for the path expression
                jsonpath_expr = (
                    crit.get("jsonpath")
                    or crit.get("jmespath")
                    or crit.get("xpath")
                    or crit.get("path")
                )
                # self.log.debug(f"JSONPATH / JMESPATH expression: {jsonpath_expr!r}")m

                passed = False
                expected = None
                msg = "No Matching JSONPath"

                try:
                    # ---------- Parse input ----------
                    if isinstance(text, (dict, list)):
                        data = text
                    else:
                        data = json.loads(text)

                    # self.log.debug(f"JSON parsed type={type(data).__name__}")
                    if isinstance(data, dict) and "message" in data:
                        self.log.error(f"API error message present: {data.get('message')}")

                    if not jsonpath_expr:
                        msg = "No jsonpath / jmespath / xpath / path configured"
                    else:
                        matches = []

                        # ---- Strategy 1: jsonpath-ng (supports $.results[0].digest) ----
                        try:
                            from jsonpath_ng import parse as jsonpath_parse
                            from jsonpath_ng.ext import parse as jsonpath_ext_parse

                            # Prefer the extended parser (filters, etc.)
                            try:
                                expr = jsonpath_ext_parse(jsonpath_expr)
                            except Exception:
                                expr = jsonpath_parse(jsonpath_expr)

                            matches = [m.value for m in expr.find(data)]
                            # self.log.debug(f"jsonpath-ng matched {len(matches)} value(s)")
                        except Exception as e1:
                            self.log.error(f"jsonpath-ng failed: {e1}")

                            # ---- Strategy 2: jmespath (no leading $) ----
                            try:
                                import jmespath

                                jmes_expr = jsonpath_expr.lstrip("$").lstrip(".")
                                # Convert common JSONPath array syntax that jmespath understands
                                result = jmespath.search(jmes_expr, data)

                                if result is None:
                                    matches = []
                                elif isinstance(result, list):
                                    matches = result
                                else:
                                    matches = [result]

                                self.log.debug(f"jmespath matched {len(matches)} value(s)")
                            except Exception as e2:
                                raise RuntimeError(
                                    f"Both jsonpath-ng and jmespath failed. "
                                    f"jsonpath-ng: {e1}; jmespath: {e2}"
                                ) from e2

                        if not matches:
                            # Optional default value when nothing matches
                            if "default" in crit:
                                selected = crit["default"]
                                passed = True
                                msg = "JSONPath used configured default"
                                expected = selected
                            else:
                                msg = "JSONPath does not match any value"
                        else:
                            index = crit.get("index", 0)
                            join_with = crit.get("join")
                            all_matches = bool(crit.get("all", False))

                            # ---- Select value(s) ----
                            if all_matches:
                                selected = matches
                            elif join_with is not None:
                                selected = join_with.join(_json_value_text(v) for v in matches)
                            else:
                                # Support negative indices (Python style)
                                try:
                                    selected = matches[index]
                                except IndexError:
                                    selected = matches[0] if matches else None
                                    self.log.warning(
                                        f"index={index} out of range (len={len(matches)}), "
                                        f"falling back to first match"
                                    )

                            # ---- Transforms ----
                            transforms = crit.get("transform") or []
                            if isinstance(transforms, str):
                                transforms = [transforms]

                            def apply_transform(val, rules):
                                # A null stays null: stringifying it would turn it into
                                # the key "None" (see _json_value_text).
                                if val is None:
                                    return None
                                # Always work on a string representation
                                if not isinstance(val, str):
                                    val = _json_value_text(val)

                                for rule in rules:
                                    if not isinstance(rule, str):
                                        continue
                                    rule = rule.strip()

                                    if rule == "trim":
                                        val = val.strip()
                                    elif rule == "lower":
                                        val = val.lower()
                                    elif rule == "upper":
                                        val = val.upper()
                                    elif rule == "json":  # re-parse if it looks like JSON
                                        try:
                                            val = json.loads(val)
                                        except Exception:
                                            pass
                                    elif rule.startswith("remove_prefix:"):
                                        prefix = rule.split(":", 1)[1]
                                        val = val.removeprefix(prefix)
                                    elif rule.startswith("remove_suffix:"):
                                        suffix = rule.split(":", 1)[1]
                                        val = val.removesuffix(suffix)
                                    elif rule.startswith("replace:"):
                                        parts = rule.split(":", 2)
                                        if len(parts) == 3:
                                            _, old, new = parts
                                            val = val.replace(old, new)
                                    elif rule.startswith("regex:"):
                                        # regex:<pattern>  or  regex:<pattern>:<group>
                                        import re

                                        parts = rule.split(":", 2)
                                        pattern = parts[1]
                                        group = int(parts[2]) if len(parts) > 2 else 0
                                        m = re.search(pattern, val)
                                        if m:
                                            val = m.group(group)
                                    elif rule.startswith("substring:"):
                                        # substring:start:end   (Python slice)
                                        parts = rule.split(":")
                                        start = (
                                            int(parts[1]) if len(parts) > 1 and parts[1] else None
                                        )
                                        end = int(parts[2]) if len(parts) > 2 and parts[2] else None
                                        val = val[start:end]
                                    elif rule.startswith("split:"):
                                        # split:<sep>:<index>
                                        parts = rule.split(":", 2)
                                        sep = parts[1] if len(parts) > 1 else " "
                                        idx = int(parts[2]) if len(parts) > 2 else 0
                                        chunks = val.split(sep)
                                        val = chunks[idx] if 0 <= idx < len(chunks) else val

                                return val

                            if transforms:
                                if isinstance(selected, list):
                                    selected = [apply_transform(v, transforms) for v in selected]
                                else:
                                    selected = apply_transform(selected, transforms)

                            # ---- Normalize expected value for change detection ----
                            # Always produce a stable, comparable value (preferably str)
                            if isinstance(selected, (dict, list)):
                                expected = json.dumps(selected, ensure_ascii=False, sort_keys=True)
                            else:
                                expected = selected

                            passed = True
                            msg = "JSONPath Matched"
                            # self.log.debug(
                            #     f"JSONPATH matched → type={type(expected).__name__}, "
                            #     f"value={expected!r}"
                            # )

                except json.JSONDecodeError as e:
                    msg = f"Failed to parse JSON: {e}"
                    self.log.error(msg)
                except Exception as e:
                    msg = f"JSONPath execution error: {e}"
                    self.log.error(msg, exc_info=True)
            else:
                passed = False
                msg = "Unknown check type"

            status_symbol = "✓" if passed else "✗"
            results.append(f"{status_symbol} {cname}: {msg}")
            if not passed:
                all_passed = False

        summary = " | ".join(results)

        # Make sure changedetection always has a change_key to avoid notification flood.
        # TODO: get this fixed and remove this workaround
        # if is_changedetection and not expected:
        # self.log.debug(f"change_key={expected}")
        # Normalize; blank → None so caller does not treat as a new key
        if expected is not None and not isinstance(expected, str):
            expected = str(expected)
        if isinstance(expected, str):
            expected = expected.strip() or None
        if not expected:
            self.log.info(
                "No change_key extracted this probe — keep previous. %s",
                item.get("name", "NoName"),
            )
            expected = None

        return (text if all_passed else None, summary, expected)

    def _check_single_xpath(
        self, text: str, xpath: str, expected: str | None = None
    ) -> tuple[bool, str]:
        try:
            tree = html.fromstring(text)
            results = tree.xpath(xpath or "")

            if not results:
                self.log.warning(
                    f"XPATH no match, raw text length={len(text)}, snippet={text[:2000]!r}"
                )
                return False, "Element not found"

            extracted = []
            for item in results:
                val = (
                    item.xpath("string(.)").strip() if hasattr(item, "xpath") else str(item).strip()
                )
                if not val:
                    val = (
                        html.tostring(item, encoding="unicode", method="text").strip()
                        if hasattr(item, "tag")
                        else str(item)
                    )
                if val:
                    extracted.append(val)

            if not extracted:
                return False, "No text content"

            actual = extracted[0]
            # self.log.debug(f"XPATH parse actual: {actual}")
            match = (not expected) or expected.lower() in actual.lower()
            return match, actual
        except Exception as e:
            return False, f"Execution error: {e}"
