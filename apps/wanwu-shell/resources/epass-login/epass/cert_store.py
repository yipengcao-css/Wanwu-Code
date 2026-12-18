# -*- coding: utf-8 -*-
"""Windows CryptoAPI certificate store pre-flight check and winscard reader watcher."""

from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
from dataclasses import dataclass
import threading
import time
from typing import Any, Callable

CERT_NAME_SIMPLE_DISPLAY_TYPE = 4
CERT_NAME_ISSUER_FLAG = 1
CERT_KEY_PROV_INFO_PROP_ID = 2

SCARD_SCOPE_USER = 0
SCARD_S_SUCCESS = 0
SCARD_E_NO_READERS_AVAILABLE = 0x8010002E
SCARD_E_TIMEOUT = 0x8010000A
SCARD_E_CANCELLED = 0x80100002
SCARD_STATE_UNAWARE = 0x00000000
SCARD_STATE_CHANGED = 0x00000002

_SMARTCARD_PROV_HINTS = (
    "smart card",
    "smartcard",
    "epass",
    "entersafe",
    "feitian",
    "eps2003",
)


@dataclass
class CertInfo:
    subject: str
    issuer: str
    serial: str
    is_smartcard: bool

    def summary(self) -> str:
        tag = "SmartCard" if self.is_smartcard else "Store"
        return f"{self.subject} ({self.issuer}, SN={self.serial}, {tag})"


class _CRYPT_INTEGER_BLOB(ctypes.Structure):
    _fields_ = [("cbData", wt.DWORD), ("pbData", ctypes.POINTER(ctypes.c_ubyte))]


class _CERT_INFO(ctypes.Structure):
    _fields_ = [
        ("dwVersion", wt.DWORD),
        ("SerialNumber", _CRYPT_INTEGER_BLOB),
    ]


class _CERT_CONTEXT(ctypes.Structure):
    _fields_ = [
        ("dwCertEncodingType", wt.DWORD),
        ("pbCertEncoded", ctypes.POINTER(ctypes.c_ubyte)),
        ("cbCertEncoded", wt.DWORD),
        ("pCertInfo", ctypes.POINTER(_CERT_INFO)),
        ("hCertStore", ctypes.c_void_p),
    ]


class _CRYPT_KEY_PROV_INFO(ctypes.Structure):
    _fields_ = [
        ("pwszContainerName", wt.LPWSTR),
        ("pwszProvName", wt.LPWSTR),
        ("dwProvType", wt.DWORD),
        ("dwFlags", wt.DWORD),
        ("cProvParam", wt.DWORD),
        ("rgProvParam", ctypes.c_void_p),
        ("dwKeySpec", wt.DWORD),
    ]


class _SCARD_READERSTATEW(ctypes.Structure):
    _fields_ = [
        ("szReader", wt.LPCWSTR),
        ("pvUserData", ctypes.c_void_p),
        ("dwCurrentState", wt.DWORD),
        ("dwEventState", wt.DWORD),
        ("cbAtr", wt.DWORD),
        ("rgbAtr", ctypes.c_ubyte * 36),
    ]


_crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
_crypt32.CertOpenSystemStoreW.argtypes = [ctypes.c_void_p, wt.LPCWSTR]
_crypt32.CertOpenSystemStoreW.restype = ctypes.c_void_p
_crypt32.CertEnumCertificatesInStore.argtypes = [
    ctypes.c_void_p,
    ctypes.POINTER(_CERT_CONTEXT),
]
_crypt32.CertEnumCertificatesInStore.restype = ctypes.POINTER(_CERT_CONTEXT)
_crypt32.CertCloseStore.argtypes = [ctypes.c_void_p, wt.DWORD]
_crypt32.CertCloseStore.restype = wt.BOOL
_crypt32.CertGetNameStringW.argtypes = [
    ctypes.POINTER(_CERT_CONTEXT),
    wt.DWORD,
    wt.DWORD,
    ctypes.c_void_p,
    wt.LPWSTR,
    wt.DWORD,
]
_crypt32.CertGetNameStringW.restype = wt.DWORD
_crypt32.CertVerifyTimeValidity.argtypes = [ctypes.c_void_p, ctypes.POINTER(_CERT_INFO)]
_crypt32.CertVerifyTimeValidity.restype = ctypes.c_long
_crypt32.CertGetCertificateContextProperty.argtypes = [
    ctypes.POINTER(_CERT_CONTEXT),
    wt.DWORD,
    ctypes.c_void_p,
    ctypes.POINTER(wt.DWORD),
]
_crypt32.CertGetCertificateContextProperty.restype = wt.BOOL


def _load_winscard():
    try:
        sc = ctypes.WinDLL("winscard")
        sc.SCardEstablishContext.argtypes = [
            wt.DWORD,
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_size_t),
        ]
        sc.SCardEstablishContext.restype = wt.DWORD
        sc.SCardReleaseContext.argtypes = [ctypes.c_size_t]
        sc.SCardReleaseContext.restype = wt.DWORD
        sc.SCardListReadersW.argtypes = [
            ctypes.c_size_t,
            wt.LPCWSTR,
            wt.LPWSTR,
            ctypes.POINTER(wt.DWORD),
        ]
        sc.SCardListReadersW.restype = wt.DWORD
        sc.SCardGetStatusChangeW.argtypes = [
            ctypes.c_size_t,
            wt.DWORD,
            ctypes.POINTER(_SCARD_READERSTATEW),
            wt.DWORD,
        ]
        sc.SCardGetStatusChangeW.restype = wt.DWORD
        sc.SCardCancel.argtypes = [ctypes.c_size_t]
        sc.SCardCancel.restype = wt.DWORD
        return sc
    except Exception:
        return None


_winscard = _load_winscard()


def _cert_name(pctx, flags: int = 0) -> str:
    n = _crypt32.CertGetNameStringW(pctx, CERT_NAME_SIMPLE_DISPLAY_TYPE, flags, None, None, 0)
    if n <= 1:
        return ""
    buf = ctypes.create_unicode_buffer(n)
    _crypt32.CertGetNameStringW(pctx, CERT_NAME_SIMPLE_DISPLAY_TYPE, flags, None, buf, n)
    return buf.value.strip()


def _cert_serial(pctx) -> str:
    try:
        blob = pctx.contents.pCertInfo.contents.SerialNumber
        if blob.cbData <= 0 or not blob.pbData:
            return ""
        raw = bytes(blob.pbData[i] for i in range(blob.cbData))
        return raw[::-1].hex().upper()
    except Exception:
        return ""


def _cert_is_smartcard(pctx) -> bool:
    size = wt.DWORD(0)
    if not _crypt32.CertGetCertificateContextProperty(
        pctx, CERT_KEY_PROV_INFO_PROP_ID, None, ctypes.byref(size)
    ):
        return False
    if size.value <= 0:
        return False
    buf = ctypes.create_string_buffer(size.value)
    if not _crypt32.CertGetCertificateContextProperty(
        pctx, CERT_KEY_PROV_INFO_PROP_ID, buf, ctypes.byref(size)
    ):
        return False
    info = ctypes.cast(buf, ctypes.POINTER(_CRYPT_KEY_PROV_INFO)).contents
    prov = (info.pwszProvName or "").lower()
    return any(h in prov for h in _SMARTCARD_PROV_HINTS)


def list_my_certs(include_expired: bool = False) -> list[CertInfo]:
    """Enumerate valid certificates in current user's Windows MY certificate store."""
    store = _crypt32.CertOpenSystemStoreW(None, "MY")
    if not store:
        raise OSError(ctypes.get_last_error(), "CertOpenSystemStoreW(MY) failed")
    out: list[CertInfo] = []
    try:
        pctx = ctypes.POINTER(_CERT_CONTEXT)()
        while True:
            pctx = _crypt32.CertEnumCertificatesInStore(store, pctx)
            if not pctx:
                break
            if not include_expired:
                if _crypt32.CertVerifyTimeValidity(None, pctx.contents.pCertInfo) != 0:
                    continue
            out.append(
                CertInfo(
                    subject=_cert_name(pctx, 0),
                    issuer=_cert_name(pctx, CERT_NAME_ISSUER_FLAG),
                    serial=_cert_serial(pctx),
                    is_smartcard=_cert_is_smartcard(pctx),
                )
            )
    finally:
        _crypt32.CertCloseStore(store, 0)
    return out


def list_smartcard_readers() -> list[str]:
    """List currently attached smart card readers via winscard.dll."""
    if not _winscard:
        return []
    hctx = ctypes.c_size_t(0)
    if _winscard.SCardEstablishContext(SCARD_SCOPE_USER, None, None, ctypes.byref(hctx)) != SCARD_S_SUCCESS:
        return []
    try:
        cch = wt.DWORD(0)
        rc = _winscard.SCardListReadersW(hctx, None, None, ctypes.byref(cch))
        if rc != SCARD_S_SUCCESS or cch.value <= 1:
            return []
        buf = ctypes.create_unicode_buffer(cch.value)
        rc = _winscard.SCardListReadersW(hctx, None, buf, ctypes.byref(cch))
        if rc != SCARD_S_SUCCESS:
            return []
        raw = ctypes.wstring_at(buf, cch.value)
        return [r for r in raw.split("\x00") if r]
    finally:
        _winscard.SCardReleaseContext(hctx)


def match_certs(
    installed: list[CertInfo], configured: list[dict[str, Any]]
) -> tuple[CertInfo | None, dict[str, Any] | None]:
    """Match configured certs in priority order, preferring smartcard-backed certs."""
    smart = [c for c in installed if c.is_smartcard]
    others = [c for c in installed if not c.is_smartcard]
    for pool in (smart, others):
        for cfg in configured:
            kw = str(cfg.get("match") or "").strip().lower()
            if not kw:
                continue
            for cert in pool:
                hay = f"{cert.subject} {cert.issuer} {cert.serial}".lower()
                if kw in hay:
                    return cert, cfg
    return None, None


def preflight_cert_check(
    configured: list[dict[str, Any]],
    retries: int = 3,
    retry_delay: float = 2.0,
) -> tuple[str, CertInfo | None, dict[str, Any] | None, list[CertInfo]]:
    """Pre-flight check before launching Edge.

    Returns (status, matched_cert, matched_cfg, all_certs) where status is one of:
    - "matched"
    - "no_card"
    - "not_matched"
    - "store_error"
    """
    last_certs: list[CertInfo] = []
    attempts = max(1, retries)
    for attempt in range(attempts):
        try:
            certs = list_my_certs()
        except Exception:
            return "store_error", None, None, []
        last_certs = certs
        ci, cc = match_certs(certs, configured)
        if ci is not None and cc is not None:
            return "matched", ci, cc, certs

        readers = list_smartcard_readers()
        if not readers:
            return ("not_matched" if certs else "no_card"), None, None, certs
        if attempt + 1 < attempts and retry_delay > 0:
            time.sleep(retry_delay)

    return ("not_matched" if last_certs else "no_card"), None, None, last_certs


class SmartCardWatcher(threading.Thread):
    """Background listener for smartcard reader/card insertion events via winscard."""

    def __init__(self, on_change: Callable[[], None], stop_event: threading.Event) -> None:
        super().__init__(daemon=True, name="SmartCardWatcher")
        self._on_change = on_change
        self._stop = stop_event
        self._hctx: int = 0

    def cancel(self) -> None:
        if _winscard and self._hctx:
            try:
                _winscard.SCardCancel(ctypes.c_size_t(self._hctx))
            except Exception:
                pass

    def run(self) -> None:
        if not _winscard:
            return
        hctx = ctypes.c_size_t(0)
        if _winscard.SCardEstablishContext(SCARD_SCOPE_USER, None, None, ctypes.byref(hctx)) != SCARD_S_SUCCESS:
            return
        self._hctx = hctx.value
        try:
            state = _SCARD_READERSTATEW()
            state.szReader = r"\\?PnP?\Notification"
            state.dwCurrentState = SCARD_STATE_UNAWARE
            # Prime initial state
            _winscard.SCardGetStatusChangeW(hctx, 100, ctypes.byref(state), 1)
            state.dwCurrentState = state.dwEventState & ~SCARD_STATE_CHANGED

            while not self._stop.is_set():
                rc = _winscard.SCardGetStatusChangeW(hctx, 3000, ctypes.byref(state), 1)
                if rc == SCARD_E_TIMEOUT:
                    continue
                if rc == SCARD_E_CANCELLED or self._stop.is_set():
                    break
                if rc != SCARD_S_SUCCESS:
                    self._stop.wait(5.0)
                    continue
                if state.dwEventState & SCARD_STATE_CHANGED:
                    state.dwCurrentState = state.dwEventState & ~SCARD_STATE_CHANGED
                    try:
                        self._on_change()
                    except Exception:
                        pass
        finally:
            self._hctx = 0
            try:
                _winscard.SCardReleaseContext(hctx)
            except Exception:
                pass
