"""TLS_CERT — certificate expiry / optional hostname check."""

from __future__ import annotations

import asyncio
import ssl
import time
from datetime import datetime, timezone
from pathlib import Path

from app.checks.alert_state import alert_state_root, load_state, save_state, state_path
from app.checks.base import BaseChecker, register_checker
from app.checks.criteria_util import parse_criteria, parse_host_port, tls_settings_from_cfg
from app.core.models.check_result import CheckResult
from app.enums.change_type import ChangeType
from app.enums.check_type import CheckType
from app.enums.status_type import MessagePrefix as mp
from app.enums.status_type import Status


def _fetch_cert(host: str, port: int, timeout: float, check_hostname: bool):
    """Blocking TLS handshake; returns (cert_dict, notAfter_datetime)."""
    ctx = ssl.create_default_context()
    ctx.check_hostname = bool(check_hostname)
    ctx.verify_mode = ssl.CERT_REQUIRED if check_hostname else ssl.CERT_NONE
    if not check_hostname:
        ctx.verify_mode = ssl.CERT_NONE
        ctx.check_hostname = False

    with __import__("socket").create_connection((host, port), timeout=timeout) as sock:
        with ctx.wrap_socket(sock, server_hostname=host) as ssock:
            cert = ssock.getpeercert()
            if not cert:
                der = ssock.getpeercert(binary_form=True)
                from OpenSSL import crypto

                x509 = crypto.load_certificate(crypto.FILETYPE_ASN1, der)
                not_after = datetime.strptime(
                    x509.get_notAfter().decode("ascii"), "%Y%m%d%H%M%SZ"
                ).replace(tzinfo=timezone.utc)
                return {
                    "subject": (),
                    "notAfter": not_after.strftime("%b %d %H:%M:%S %Y %Z"),
                }, not_after

    not_after_s = cert.get("notAfter")
    not_after = datetime.strptime(not_after_s, "%b %d %H:%M:%S %Y %Z").replace(tzinfo=timezone.utc)
    return cert, not_after


def _fetch_cert_stdlib(host: str, port: int, timeout: float):
    """Prefer stdlib only: CERT_NONE + binary cert via ssl without pyOpenSSL."""
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    with __import__("socket").create_connection((host, port), timeout=timeout) as sock:
        with ctx.wrap_socket(sock, server_hostname=host) as ssock:
            der = ssock.getpeercert(binary_form=True)
    return _not_after_from_der(der)


def _not_after_from_der(der: bytes):
    """Extract notAfter from DER (UTCTime / GeneralizedTime)."""
    times = []
    i = 0
    while i < len(der) - 2:
        tag = der[i]
        if tag in (0x17, 0x18):
            ln = der[i + 1]
            if ln < 0x80 and i + 2 + ln <= len(der):
                raw = der[i + 2 : i + 2 + ln].decode("ascii", errors="ignore")
                times.append((tag, raw))
                i += 2 + ln
                continue
        i += 1
    if len(times) < 2:
        raise ValueError("notAfter not found in certificate")
    raw = times[1][1]
    if times[1][0] == 0x17:
        yy = int(raw[0:2])
        year = 2000 + yy if yy < 50 else 1900 + yy
        not_after = datetime(
            year,
            int(raw[2:4]),
            int(raw[4:6]),
            int(raw[6:8]),
            int(raw[8:10]),
            int(raw[10:12]),
            tzinfo=timezone.utc,
        )
    else:
        not_after = datetime(
            int(raw[0:4]),
            int(raw[4:6]),
            int(raw[6:8]),
            int(raw[8:10]),
            int(raw[10:12]),
            int(raw[12:14]),
            tzinfo=timezone.utc,
        )
    return not_after


@register_checker(CheckType.TLS_CERT.value)
class TlsCertChecker(BaseChecker):
    """
    criteria:
      {"warn_days": 14, "critical_days": 3, "check_hostname": false, "timeout": 10}
    settings.yaml checkers.tls.enabled can disable (returns NORMAL skip message).
    """

    STATE_DIR = alert_state_root() / "tls_cert_check"

    async def check(self, session, item, in_dnd=False, in_maintenance=False):
        tls_cfg = tls_settings_from_cfg(self.cfg)
        if not tls_cfg.get("enabled", True):
            start = time.time()
            msg = f"{mp.MSG_NORMAL}TLS check disabled in settings"
            await self.post_status(session, item, Status.NORMAL.value, msg, start)
            return CheckResult(triggered=False, status=Status.NORMAL, message=msg)

        url = item.get("url") or ""
        name = item.get("name") or url
        display = f"{name} : {url}"
        rules = parse_criteria(item)
        warn_days = int(rules.get("warn_days") or tls_cfg.get("default_warn_days") or 14)
        critical_days = int(rules.get("critical_days") or tls_cfg.get("default_critical_days") or 3)
        timeout = float(rules.get("timeout") or 10)
        check_hostname = bool(rules.get("check_hostname") or False)

        try:
            host, port = parse_host_port(url, default_port=443)
        except Exception as e:
            return CheckResult(triggered=False, status=Status.ABNORMAL, message=f"bad url: {e}")

        state_file = state_path(self.STATE_DIR, item)
        state = load_state(state_file)
        start = time.time()

        handshake_ok = False
        try:
            not_after = await asyncio.to_thread(_fetch_cert_stdlib, host, port, timeout)
            handshake_ok = True
            now = datetime.now(timezone.utc)
            days_left = (not_after - now).total_seconds() / 86400.0
            if days_left < 0:
                status = Status.ABNORMAL
                msg = f"{mp.MSG_ABNORMAL}Certificate expired {abs(days_left):.1f} days ago ({not_after.date()})"
                ok = False
            elif days_left <= critical_days:
                status = Status.ABNORMAL
                msg = f"{mp.MSG_ABNORMAL}Certificate expires in {days_left:.1f} days (critical≤{critical_days})"
                ok = False
            elif days_left <= warn_days:
                status = Status.ABNORMAL
                msg = f"{mp.MSG_ABNORMAL}Certificate expires in {days_left:.1f} days (warn≤{warn_days})"
                ok = False
            else:
                status = Status.NORMAL
                msg = f"{mp.MSG_NORMAL}Certificate OK — {days_left:.1f} days left (until {not_after.date()})"
                ok = True
        except Exception as e:
            status = Status.ABNORMAL
            msg = f"{mp.MSG_ABNORMAL}TLS error: {e!r}"
            ok = False
            days_left = None

        response_time_ms = int((time.time() - start) * 1000) if handshake_ok else None

        triggered = False
        title = None
        content = None

        if ok:
            if self.on_success(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Recovered"
                content = f"{display}\nCertificate OK."
        else:
            if self.on_failure(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - TLS"
                content = f"{display}\n{msg}"
        save_state(state_file, state)
        await self.post_status(
            session,
            item,
            status.value,
            msg,
            start,
            ChangeType.REACHABILITY,
            str(days_left if days_left is not None else ""),
            response_time_ms=response_time_ms,
        )
        return CheckResult(
            triggered=triggered,
            status=status,
            event="tls_cert",
            message=msg,
            data={
                "days_left": days_left,
                "host": host,
                "port": port,
                "title": title,
                "content": content,
            },
        )
