#!/usr/bin/env python3
# RxJaFM read-only assets: texts, band names, the F icon, and the Shift_JIS
# status texts (raw bytes: the resident renderer takes Shift_JIS strings).
#
#   ./gen_assets.py rxjafm_assets.bin rxjafm_assets.h
import os, sys
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from app_assets import Assets

a = Assets("RXJAFM")
a.text("T_FM", "FM")
a.text("T_SAVE", "SAVE?")
a.text("T_DEL", "DEL?")
a.text("T_ASCAN", "A-SCAN(")
a.text("T_MSCAN", "M-SCAN")
a.text("T_MR", "MR(FM")
a.text("T_VFO", "VFO")
a.text("T_VFO_CH", "VFO(FM")
a.text("T_CH", "FM-")
a.text("T_RX", "RX")
a.table("BAND_NAME", ["87.5-108M", "76-108M", "76-90M", "64-76M"])   # by band 0..3
# Shift_JIS UI texts (the station names themselves come from fm_name_read).
a.raw("TJ_SAVE", "保存?".encode("shift_jis") + b"\x00")
a.raw("TJ_DEL", "削除?".encode("shift_jis") + b"\x00")
a.raw("TJ_RX", "受信中".encode("shift_jis") + b"\x00")
a.u8("BMP_F", [0x3e,0x7f,0x41,0x75,0x75,0x75,0x7d,0x7f,0x3e])
a.main()
