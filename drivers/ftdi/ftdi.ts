// FTDI's USB serial converters (FT232A, B and R, FT2232C, D and H, FT4232H,
// FT232H, FT230X and the like), and the many products made of them under
// IDs of their own. Each of a chip's ports is an interface of its own, with
// a bulk endpoint each way, and everything else is vendor requests to the
// device, whose wIndex says which port (in its low byte: 1 for A, 2 for B
// and so on, where the chip has several, or is one of the newer ones; 0
// on the others):
//
// - SET_BAUD_RATE: a divisor of a 3 MHz clock, or of 12 MHz for the
//   hi-speed chips' faster rates, as 14 bits of whole number and an eighth
//   (AN_120 3, 4.3, 4.4), whose code goes in wValue's top two bits and
//   wIndex (its high byte where the low one says the port), with the clock;
// - SET_DATA: data bits, parity, stop bits and a break; MODEM_CTRL: DTR and
//   RTS, each with a bit that says it's to change; SET_FLOW_CTRL: RTS/CTS,
//   in wIndex's high byte;
// - SET_LATENCY_TIMER: how long the chip holds a packet that isn't full
//   before sending it anyway (16 ms, as it is at power-up: AN232B-04 3.1);
//   RESET: what's in its buffers thrown away, as it's opened;
// - GET_MODEM_STATUS: the two bytes below, asked for: whether its
//   transmitter is empty.
//
// Every packet that comes begins with two bytes of status, the modem lines'
// and the line's (an overrun, parity and framing errors, a break), and the
// data follows. Without data, they repeat the line's of the last character,
// so only what wasn't there before counts then; a break is the 00h that ends
// a packet's data, which isn't data. Reads ask for what the latency timer's worth of data at the
// rate fills, so that a trickle isn't held back long in a big transfer
// (AN232B-04 3.3).
//
// Which chip it is comes from bcdDevice; the first ports of debug probes,
// wired for JTAG, are left alone, by their quirks (FTDI_QUIRKS, and the
// ftdi.quirks= boot option: "0403:6010:xds100,..."). The IDs, the chips and
// the quirks are derived from FreeBSD's (BSD-2-Clause:
// kernel/src/usb/NOTICES.md).
import { print } from "jsos:intrinsics";
import type { Driver, DriverInstance } from "@/hw/device";
import type { LineEvent, LineSettings } from "@/serial";
import type { UsbDevice } from "@/usb/core";
import { UsbError, XFER_BULK } from "@/usb/hcd";
import { quirksOf } from "@/usb/quirks";
import {
  UsbSerial,
  VENDOR_IN,
  VENDOR_OUT,
  endpointOf,
  hasBulkPair,
  parityCode,
  stopCode,
  type Chip,
  type Received,
} from "@/usb/usbserial";

/** FTDI's chips, by what they're called. */
export type FtdiVariant =
  | "FT232A"
  | "FT232B"
  | "FT2232D"
  | "FT232R"
  | "FT2232H"
  | "FT4232H"
  | "FT232H"
  | "FT230X";

/** What's off about a device made of an FTDI chip. */
export type FtdiQuirk =
  /** Its first port (interface 0) is wired for JTAG, and left for whatever drives that. */
  | "jtag"
  /** Its first port is JTAG if its product string begins with "XDS100V" (TI's debug probes, under FTDI's own IDs). */
  | "xds100";

export const FTDI_QUIRK_NAMES: readonly FtdiQuirk[] = ["jtag", "xds100"];

export const FTDI_QUIRKS: Readonly<Record<string, readonly FtdiQuirk[]>> = {
  "0403:6010": ["xds100"], // FTDI FT2232C, D and H
  "0403:a6d0": ["jtag"], // TI XDS100v2
  "0403:a6d1": ["jtag"], // TI XDS100v3
  "0403:baf8": ["jtag"], // OOCDlink
  "0403:bbe2": ["jtag"], // KT-LINK
  "0403:bca0": ["jtag"], // Signalyzer ST
  "0403:bca1": ["jtag"], // Signalyzer Lite
  "0403:bca2": ["jtag"], // Signalyzer SH2
  "0403:bca4": ["jtag"], // Signalyzer SH4
  "0403:bcd8": ["jtag"], // Luminary Micro LM3S development board
  "0403:bcd9": ["jtag"], // Luminary Micro LM3S evaluation board
  "0403:bcda": ["jtag"], // Luminary Micro LM3S ICDI board
  "0403:bdc8": ["jtag"], // Turtelizer 2
  "0456:f000": ["jtag"], // Analog Devices gnICE
  "0456:f001": ["jtag"], // Analog Devices gnICE+
  "1457:5118": ["jtag"], // FIC Neo1973 debug board
  "15ba:0003": ["jtag"], // Olimex ARM-USB-OCD
  "15ba:002b": ["jtag"], // Olimex ARM-USB-OCD-H
  "1c0c:0102": ["jtag"], // Ionics PlugComputer
  "20b7:0713": ["jtag"], // Qi Hardware JTAG serial
  "9e88:9e8f": ["jtag"], // Marvell SheevaPlug
};

/** The devices made of FTDI's chips, by vendor and product ID. */
const IDS: ReadonlySet<string> = new Set([
  "03eb:2109", // ATMEL STK541
  "0403:5259", // FTDI SCX8 USB PHOENIX
  "0403:6001", // FTDI SERIAL 8U232AM
  "0403:6004", // FTDI SERIAL 8U232AM4
  "0403:6006", // FTDI 8U232AM ALT
  "0403:6010", // FTDI SERIAL 2232C
  "0403:6011", // FTDI SERIAL 4232H
  "0403:6014", // FTDI 232H
  "0403:6015", // FTDI 232EX
  "0403:6040", // FTDI FT2233HP
  "0403:6041", // FTDI FT4233HP
  "0403:6042", // FTDI FT2232HP
  "0403:6043", // FTDI FT4232HP
  "0403:6044", // FTDI FT233HP
  "0403:6045", // FTDI FT232HP
  "0403:6048", // FTDI FT4232HA
  "0403:8372", // FTDI SERIAL 8U100AX
  "0403:8a98", // FTDI TIAO
  "0403:9378", // FTDI GENERIC
  "0403:9379", // FTDI SR RADIO
  "0403:937a", // FTDI XM RADIO
  "0403:937c", // FTDI HD RADIO
  "0403:9868", // FTDI DOTEC
  "0403:9e90", // FTDI SERIAL 2232D
  "0403:9f80", // FTDI CANDAPTER
  "0403:a6d0", // FTDI XDS100V2
  "0403:a6d1", // FTDI XDS100V3
  "0403:abb8", // FTDI NXTCAM
  "0403:b810", // FTDI USINT CAT
  "0403:b811", // FTDI USINT WKEY
  "0403:b812", // FTDI USINT RS232
  "0403:baf8", // FTDI OOCDLINK
  "0403:bbe2", // FTDI KTLINK
  "0403:bca0", // FTDI SIGNALYZER ST
  "0403:bca1", // FTDI SIGNALYZER SLITE
  "0403:bca2", // FTDI SIGNALYZER SH2
  "0403:bca4", // FTDI SIGNALYZER SH4
  "0403:bcd8", // FTDI LM3S DEVEL BOARD
  "0403:bcd9", // FTDI LM3S EVAL BOARD
  "0403:bcda", // FTDI LM3S ICDI B BOARD
  "0403:bdc8", // FTDI TURTELIZER2
  "0403:bfd8", // FTDI OPENDCC
  "0403:bfd9", // FTDI OPENDCC SNIFFER
  "0403:bfda", // FTDI OPENDCC THROTTLE
  "0403:bfdb", // FTDI OPENDCC GATEWAY
  "0403:bfdc", // FTDI OPENDCC GBM
  "0403:c7d0", // FTDI RRCIRKITS LOCOBUFFER
  "0403:c850", // FTDI DMX4ALL
  "0403:c991", // FTDI ASK RDR400
  "0403:caa0", // FTDI MICRO CHAMELEON
  "0403:cc48", // FTDI TACTRIX OPENPORT 13M
  "0403:cc49", // FTDI TACTRIX OPENPORT 13S
  "0403:cc4a", // FTDI TACTRIX OPENPORT 13U
  "0403:d010", // FTDI SCS DEVICE 0
  "0403:d011", // FTDI SCS DEVICE 1
  "0403:d012", // FTDI SCS DEVICE 2
  "0403:d013", // FTDI SCS DEVICE 3
  "0403:d014", // FTDI SCS DEVICE 4
  "0403:d015", // FTDI SCS DEVICE 5
  "0403:d016", // FTDI SCS DEVICE 6
  "0403:d017", // FTDI SCS DEVICE 7
  "0403:d070", // FTDI IPLUS
  "0403:d071", // FTDI IPLUS2
  "0403:d388", // FTDI CONVERTER 0
  "0403:d389", // FTDI CONVERTER 1
  "0403:d38a", // FTDI CONVERTER 2
  "0403:d38b", // FTDI CONVERTER 3
  "0403:d38c", // FTDI CONVERTER 4
  "0403:d38d", // FTDI CONVERTER 5
  "0403:d38e", // FTDI CONVERTER 6
  "0403:d38f", // FTDI CONVERTER 7
  "0403:d578", // FTDI COM4SM
  "0403:d678", // FTDI GAMMASCOUT
  "0403:d738", // FTDI PROPOX JTAGCABLEII
  "0403:d780", // FTDI LENZ LIUSB
  "0403:daf8", // FTDI CHAMSYS 24 MASTER WING
  "0403:daf9", // FTDI CHAMSYS PC WING
  "0403:dafa", // FTDI CHAMSYS USB DMX
  "0403:dafb", // FTDI CHAMSYS MIDI TIMECODE
  "0403:dafc", // FTDI CHAMSYS MINI WING
  "0403:dafd", // FTDI CHAMSYS MAXI WING
  "0403:dafe", // FTDI CHAMSYS MEDIA WING
  "0403:daff", // FTDI CHAMSYS WING
  "0403:dc00", // FTDI WESTREX MODEL 777
  "0403:dc01", // FTDI WESTREX MODEL 8900F
  "0403:dd20", // FTDI ACG HFDUAL
  "0403:df28", // FTDI ARTEMIS
  "0403:df30", // FTDI ATIK ATK16
  "0403:df31", // FTDI ATIK ATK16HR
  "0403:df32", // FTDI ATIK ATK16C
  "0403:df33", // FTDI ATIK ATK16HRC
  "0403:df35", // FTDI ATIK ATK16IC
  "0403:e000", // FTDI ELV USR
  "0403:e001", // FTDI ELV MSM1
  "0403:e002", // FTDI ELV KL100
  "0403:e004", // FTDI ELV WS550
  "0403:e006", // FTDI ELV EC3000
  "0403:e008", // FTDI ELV WS888
  "0403:e009", // FTDI ELV TWS550
  "0403:e00a", // FTDI ELV FEM
  "0403:e050", // FTDI YEI SERVOCENTER31
  "0403:e0e4", // FTDI SITOP UPS500S
  "0403:e0e8", // FTDI ELV FHZ1300PC
  "0403:e0e9", // FTDI ELV WS500
  "0403:e0ea", // FTDI ELV HS485
  "0403:e0eb", // FTDI ELV UMS100
  "0403:e0ec", // FTDI ELV TFD128
  "0403:e0ed", // FTDI ELV FM3RX
  "0403:e0ee", // FTDI ELV WS777
  "0403:e0ef", // FTDI ELV EM1010PC
  "0403:e0f0", // FTDI ELV CSI8
  "0403:e0f1", // FTDI ELV EM1000DL
  "0403:e0f2", // FTDI ELV PCK100
  "0403:e0f3", // FTDI ELV RFP500
  "0403:e0f4", // FTDI ELV FS20SIG
  "0403:e0f5", // FTDI ELV UTP8
  "0403:e0f6", // FTDI ELV WS300PC
  "0403:e0f7", // FTDI ELV WS444PC
  "0403:e40b", // FTDI PHI FISCO
  "0403:e520", // FTDI ECO PRO CDS
  "0403:e548", // FTDI ACTIVE ROBOTS
  "0403:e6c8", // FTDI KBS
  "0403:e700", // FTDI ELSTER UNICOM
  "0403:e729", // FTDI RMP200
  "0403:e808", // FTDI GUDEADS E808
  "0403:e809", // FTDI GUDEADS E809
  "0403:e80a", // FTDI GUDEADS E80A
  "0403:e80b", // FTDI GUDEADS E80B
  "0403:e80c", // FTDI GUDEADS E80C
  "0403:e80d", // FTDI GUDEADS E80D
  "0403:e80e", // FTDI GUDEADS E80E
  "0403:e80f", // FTDI GUDEADS E80F
  "0403:e888", // FTDI EISCOU
  "0403:e889", // FTDI UOPTBR
  "0403:e88a", // FTDI EMCU2D
  "0403:e88b", // FTDI PCMSFU
  "0403:e88c", // FTDI EMCU2H
  "0403:e88d", // FTDI GUDEADS E88D
  "0403:e88e", // FTDI GUDEADS E88E
  "0403:e88f", // FTDI GUDEADS E88F
  "0403:ea90", // FTDI ECLO COM 1WIRE
  "0403:ebe0", // FTDI TNC X
  "0403:ec88", // FTDI TERATRONIK VCP
  "0403:ec89", // FTDI TERATRONIK D2XX
  "0403:ed22", // FTDI REU TINY
  "0403:ed71", // FTDI HO870
  "0403:ed72", // FTDI HO720
  "0403:ed73", // FTDI HO730
  "0403:ed74", // FTDI HO820
  "0403:ee18", // FTDI MAXSTREAM
  "0403:eee8", // FTDI MHAM KW
  "0403:eee9", // FTDI MHAM YS
  "0403:eeea", // FTDI MHAM Y6
  "0403:eeeb", // FTDI MHAM Y8
  "0403:eeec", // FTDI MHAM IC
  "0403:eeed", // FTDI MHAM DB9
  "0403:eeee", // FTDI MHAM RS232
  "0403:eeef", // FTDI MHAM Y9
  "0403:ef50", // FTDI DOMINTELL DGQG
  "0403:ef51", // FTDI DOMINTELL DUSB
  "0403:f068", // FTDI ELV UAD8
  "0403:f069", // FTDI ELV UDA7
  "0403:f06a", // FTDI ELV USI2
  "0403:f06b", // FTDI ELV T1100
  "0403:f06c", // FTDI ELV PCD200
  "0403:f06d", // FTDI ELV ULA200
  "0403:f06e", // FTDI ELV ALC8500
  "0403:f06f", // FTDI ELV FHZ1000PC
  "0403:f070", // FTDI VARDAAN
  "0403:f0c0", // FTDI PERLE ULTRAPORT
  "0403:f0c8", // FTDI SPROG II
  "0403:f208", // FTDI PIEGROUP
  "0403:f2d0", // FTDI ACTZWAVE
  "0403:f3c0", // FTDI 4N GALAXY DE 1
  "0403:f3c1", // FTDI 4N GALAXY DE 2
  "0403:f3c2", // FTDI 4N GALAXY DE 3
  "0403:f448", // FTDI SDMUSBQSS
  "0403:f449", // FTDI MASTERDEVEL2
  "0403:f44a", // FTDI FUTURE 0
  "0403:f44b", // FTDI FUTURE 1
  "0403:f44c", // FTDI FUTURE 2
  "0403:f460", // FTDI OCEANIC
  "0403:f608", // FTDI CTI USB MINI 485
  "0403:f60b", // FTDI CTI USB NANO 485
  "0403:f680", // FTDI SUUNTO SPORTS
  "0403:f850", // FTDI USB UIRT
  "0403:f857", // FTDI USBX 707
  "0403:f9d0", // FTDI CCSICDU20 0
  "0403:f9d1", // FTDI CCSICDU40 1
  "0403:f9d2", // FTDI CCSMACHX 2
  "0403:f9d3", // FTDI CCSLOAD N GO 3
  "0403:f9d4", // FTDI CCSICDU64 4
  "0403:f9d5", // FTDI CCSPRIME8 5
  "0403:fa00", // FTDI USBSERIAL
  "0403:fa01", // FTDI MX2 3
  "0403:fa02", // FTDI MX4 5
  "0403:fa03", // FTDI LK202
  "0403:fa04", // FTDI LK204
  "0403:fa05", // FTDI MTXORB 5
  "0403:fa06", // FTDI MTXORB 6
  "0403:fa10", // FTDI RELAIS
  "0403:fa33", // FTDI TAVIR STK500
  "0403:fa88", // FTDI PCDJ DAC2
  "0403:fad0", // FTDI ACCESSO
  "0403:faf0", // FTDI THORLABS
  "0403:fb58", // FTDI ELV UR100
  "0403:fb59", // FTDI ELV CLI7000
  "0403:fb5a", // FTDI ELV UM100
  "0403:fb5b", // FTDI ELV UO100
  "0403:fb5c", // FTDI ELV PPS7330
  "0403:fb5d", // FTDI ELV TFM100
  "0403:fb5e", // FTDI ELV UDF77
  "0403:fb5f", // FTDI ELV UIO88
  "0403:fb80", // FTDI R2000KU TRUE RNG
  "0403:fb99", // FTDI BCS SE923
  "0403:fbfa", // FTDI 232RL
  "0403:fc08", // FTDI CFA 632
  "0403:fc09", // FTDI CFA 634
  "0403:fc0a", // FTDI XF 547
  "0403:fc0b", // FTDI CFA 633
  "0403:fc0c", // FTDI CFA 631
  "0403:fc0d", // FTDI CFA 635
  "0403:fc0e", // FTDI XF 640
  "0403:fc0f", // FTDI XF 642
  "0403:fc60", // FTDI IRTRANS
  "0403:fc70", // FTDI SPECIAL 1
  "0403:fc71", // FTDI R2X0
  "0403:fc72", // FTDI SPECIAL 3
  "0403:fc73", // FTDI SPECIAL 4
  "0403:fc82", // FTDI SEMC DSS20
  "0403:fd60", // FTDI RM CANVIEW
  "0403:fe38", // FTDI VNHCPCUSB D
  "0403:ff00", // FTDI AMC232
  "0403:ff18", // FTDI SCIENCESCOPE LOGBOOKML
  "0403:ff1c", // FTDI SCIENCESCOPE LS LOGBOOK
  "0403:ff1d", // FTDI SCIENCESCOPE HS LOGBOOK
  "0403:ff20", // FTDI TTUSB
  "0403:ff38", // FTDI IBS US485
  "0403:ff39", // FTDI IBS PICPRO
  "0403:ff3a", // FTDI IBS PCMCIA
  "0403:ff3b", // FTDI IBS PK1
  "0403:ff3c", // FTDI IBS RS232MON
  "0403:ff3d", // FTDI IBS APP70
  "0403:ff3e", // FTDI IBS PEDO
  "0403:ff3f", // FTDI IBS PROD
  "0403:ffa8", // FTDI CANUSB
  "0411:00b3", // MELCO PCOPRS1
  "0456:f000", // ANALOGDEVICES GNICE
  "0456:f001", // ANALOGDEVICES GNICEPLUS
  "0584:b020", // RATOC REXUSB60F
  "05d1:1011", // BRAINBOXES US101
  "05d1:1013", // BRAINBOXES US324
  "05d1:1017", // BRAINBOXES US235
  "05d1:1019", // BRAINBOXES US320
  "05d1:1021", // BRAINBOXES US159
  "05d1:2011", // BRAINBOXES US701 12
  "05d1:2012", // BRAINBOXES US701 34
  "05d1:2021", // BRAINBOXES US279 12
  "05d1:2022", // BRAINBOXES US279 34
  "05d1:2023", // BRAINBOXES US279 56
  "05d1:2024", // BRAINBOXES US279 78
  "05d1:3011", // BRAINBOXES US346 12
  "05d1:3012", // BRAINBOXES US346 34
  "05d1:5001", // BRAINBOXES US257
  "05d1:5002", // BRAINBOXES US25701
  "05d1:6001", // BRAINBOXES US313
  "05d1:8001", // BRAINBOXES US842 12
  "05d1:8002", // BRAINBOXES US842 34
  "05d1:8003", // BRAINBOXES US842 56
  "05d1:8004", // BRAINBOXES US842 78
  "0647:0100", // ACTON SPECTRAPRO
  "065a:c000", // OPTO CRD7734
  "065a:c001", // OPTO CRD7734 1
  "06ce:8311", // CONTEC COM1USBH
  "0856:ac01", // BBELECTRONICS USOTL4
  "0856:ac02", // BBELECTRONICS USTL4
  "0856:ac03", // BBELECTRONICS USO9ML2
  "0856:ac11", // BBELECTRONICS USOPTL4
  "0856:ac12", // BBELECTRONICS USPTL4
  "0856:ac16", // BBELECTRONICS USO9ML2DR 2
  "0856:ac17", // BBELECTRONICS USO9ML2DR
  "0856:ac18", // BBELECTRONICS USOPTL4DR2
  "0856:ac19", // BBELECTRONICS USOPTL4DR
  "0856:ac25", // BBELECTRONICS 485USB9F 2W
  "0856:ac26", // BBELECTRONICS 485USB9F 4W
  "0856:ac27", // BBELECTRONICS 232USB9M
  "0856:ac33", // BBELECTRONICS 485USBTB 2W
  "0856:ac34", // BBELECTRONICS 485USBTB 4W
  "0856:ac49", // BBELECTRONICS TTL5USB9M
  "0856:ac50", // BBELECTRONICS TTL3USB9M
  "0856:ba02", // BBELECTRONICS ZZ PROG1 USB
  "093c:0601", // INTREPIDCS VALUECAN
  "093c:0701", // INTREPIDCS NEOVI
  "0acd:0300", // IDTECH IDT1221U
  "0b39:0103", // SIIG2 DK201
  "0b39:0421", // SIIG2 US2308
  "0c26:0004", // ICOM SP1
  "0c26:0009", // ICOM RP2C1
  "0c26:000a", // ICOM RP2C2
  "0c26:000b", // ICOM RP2D
  "0c26:000c", // ICOM RP2VT
  "0c26:000d", // ICOM RP2VR
  "0c26:0010", // ICOM RP4KVT
  "0c26:0011", // ICOM RP4KVR
  "0c26:0012", // ICOM RP2KVT
  "0c26:0013", // ICOM RP2KVR
  "0c26:0018", // ICOM OPC U UC
  "0c33:0010", // GNOTOMETRICS USB
  "0c52:2101", // SEALEVEL 2101
  "0c52:2102", // SEALEVEL 2102
  "0c52:2103", // SEALEVEL 2103
  "0c52:2104", // SEALEVEL 2104
  "0c52:2211", // SEALEVEL 2201 1
  "0c52:2212", // SEALEVEL 2202 1
  "0c52:2213", // SEALEVEL 2203 1
  "0c52:2221", // SEALEVEL 2201 2
  "0c52:2222", // SEALEVEL 2202 2
  "0c52:2223", // SEALEVEL 2203 2
  "0c52:2411", // SEALEVEL 2401 1
  "0c52:2412", // SEALEVEL 2402 1
  "0c52:2413", // SEALEVEL 2403 1
  "0c52:2421", // SEALEVEL 2401 2
  "0c52:2422", // SEALEVEL 2402 2
  "0c52:2423", // SEALEVEL 2403 2
  "0c52:2431", // SEALEVEL 2401 3
  "0c52:2432", // SEALEVEL 2402 3
  "0c52:2433", // SEALEVEL 2403 3
  "0c52:2441", // SEALEVEL 2401 4
  "0c52:2442", // SEALEVEL 2402 4
  "0c52:2443", // SEALEVEL 2403 4
  "0c52:2811", // SEALEVEL 2801 1
  "0c52:2812", // SEALEVEL 2802 1
  "0c52:2813", // SEALEVEL 2803 1
  "0c52:2821", // SEALEVEL 2801 2
  "0c52:2822", // SEALEVEL 2802 2
  "0c52:2823", // SEALEVEL 2803 2
  "0c52:2831", // SEALEVEL 2801 3
  "0c52:2832", // SEALEVEL 2802 3
  "0c52:2833", // SEALEVEL 2803 3
  "0c52:2841", // SEALEVEL 2801 4
  "0c52:2842", // SEALEVEL 2802 4
  "0c52:2843", // SEALEVEL 2803 4
  "0c52:2851", // SEALEVEL 2801 5
  "0c52:2852", // SEALEVEL 2802 5
  "0c52:2853", // SEALEVEL 2803 5
  "0c52:2861", // SEALEVEL 2801 6
  "0c52:2862", // SEALEVEL 2802 6
  "0c52:2863", // SEALEVEL 2803 6
  "0c52:2871", // SEALEVEL 2801 7
  "0c52:2872", // SEALEVEL 2802 7
  "0c52:2873", // SEALEVEL 2803 7
  "0c52:2881", // SEALEVEL 2801 8
  "0c52:2882", // SEALEVEL 2802 8
  "0c52:2883", // SEALEVEL 2803 8
  "0c52:9020", // SEALEVEL 2106
  "0c6c:04b2", // JETI SPC1201
  "0c7d:0005", // ELEKTOR FT323R
  "0d3a:0300", // POSIFLEX PP7000
  "0d46:2020", // KOBIL CONV B1
  "0d46:2021", // KOBIL CONV KAAN
  "0dcd:0001", // UNKNOWN4 NF RIC
  "0f94:0001", // FALCOM TWIST
  "0f94:0005", // FALCOM SAMBA
  "0fd8:0001", // LARSENBRUSGAARD ALTITRACK
  "103e:03e8", // TTI QL355P
  "1209:1002", // INTERBIOMETRICS IOBOARD
  "1209:1006", // INTERBIOMETRICS MINI IOBOARD
  "128d:0001", // TESTO USB INTERFACE
  "1342:0202", // MOBILITY USB SERIAL
  "1457:5118", // FIC NEO1973 DEBUG
  "1546:0501", // UBLOX XPLR M9
  "15ba:0003", // OLIMEX ARM USB OCD
  "15ba:002b", // OLIMEX ARM USB OCD H
  "1781:0c30", // METAGEEK TELLSTICK
  "1a79:6001", // BAYER CONTOUR CABLE
  "1b3d:0100", // MATRIXORBITAL FTDI RANGE 0100
  "1b3d:0101", // MATRIXORBITAL FTDI RANGE 0101
  "1b3d:0102", // MATRIXORBITAL FTDI RANGE 0102
  "1b3d:0103", // MATRIXORBITAL FTDI RANGE 0103
  "1b3d:0104", // MATRIXORBITAL FTDI RANGE 0104
  "1b3d:0105", // MATRIXORBITAL FTDI RANGE 0105
  "1b3d:0106", // MATRIXORBITAL FTDI RANGE 0106
  "1b3d:0107", // MATRIXORBITAL FTDI RANGE 0107
  "1b3d:0108", // MATRIXORBITAL FTDI RANGE 0108
  "1b3d:0109", // MATRIXORBITAL FTDI RANGE 0109
  "1b3d:010a", // MATRIXORBITAL FTDI RANGE 010A
  "1b3d:010b", // MATRIXORBITAL FTDI RANGE 010B
  "1b3d:010c", // MATRIXORBITAL FTDI RANGE 010C
  "1b3d:010d", // MATRIXORBITAL FTDI RANGE 010D
  "1b3d:010e", // MATRIXORBITAL FTDI RANGE 010E
  "1b3d:010f", // MATRIXORBITAL FTDI RANGE 010F
  "1b3d:0110", // MATRIXORBITAL FTDI RANGE 0110
  "1b3d:0111", // MATRIXORBITAL FTDI RANGE 0111
  "1b3d:0112", // MATRIXORBITAL FTDI RANGE 0112
  "1b3d:0113", // MATRIXORBITAL FTDI RANGE 0113
  "1b3d:0114", // MATRIXORBITAL FTDI RANGE 0114
  "1b3d:0115", // MATRIXORBITAL FTDI RANGE 0115
  "1b3d:0116", // MATRIXORBITAL FTDI RANGE 0116
  "1b3d:0117", // MATRIXORBITAL FTDI RANGE 0117
  "1b3d:0118", // MATRIXORBITAL FTDI RANGE 0118
  "1b3d:0119", // MATRIXORBITAL FTDI RANGE 0119
  "1b3d:011a", // MATRIXORBITAL FTDI RANGE 011A
  "1b3d:011b", // MATRIXORBITAL FTDI RANGE 011B
  "1b3d:011c", // MATRIXORBITAL FTDI RANGE 011C
  "1b3d:011d", // MATRIXORBITAL FTDI RANGE 011D
  "1b3d:011e", // MATRIXORBITAL FTDI RANGE 011E
  "1b3d:011f", // MATRIXORBITAL FTDI RANGE 011F
  "1b3d:0120", // MATRIXORBITAL FTDI RANGE 0120
  "1b3d:0121", // MATRIXORBITAL FTDI RANGE 0121
  "1b3d:0122", // MATRIXORBITAL FTDI RANGE 0122
  "1b3d:0123", // MATRIXORBITAL FTDI RANGE 0123
  "1b3d:0124", // MATRIXORBITAL FTDI RANGE 0124
  "1b3d:0125", // MATRIXORBITAL FTDI RANGE 0125
  "1b3d:0126", // MATRIXORBITAL FTDI RANGE 0126
  "1b3d:0128", // MATRIXORBITAL FTDI RANGE 0128
  "1b3d:0129", // MATRIXORBITAL FTDI RANGE 0129
  "1b3d:012a", // MATRIXORBITAL FTDI RANGE 012A
  "1b3d:012b", // MATRIXORBITAL FTDI RANGE 012B
  "1b3d:012d", // MATRIXORBITAL FTDI RANGE 012D
  "1b3d:012e", // MATRIXORBITAL FTDI RANGE 012E
  "1b3d:012f", // MATRIXORBITAL FTDI RANGE 012F
  "1b3d:0130", // MATRIXORBITAL FTDI RANGE 0130
  "1b3d:0131", // MATRIXORBITAL FTDI RANGE 0131
  "1b3d:0132", // MATRIXORBITAL FTDI RANGE 0132
  "1b3d:0133", // MATRIXORBITAL FTDI RANGE 0133
  "1b3d:0134", // MATRIXORBITAL FTDI RANGE 0134
  "1b3d:0135", // MATRIXORBITAL FTDI RANGE 0135
  "1b3d:0136", // MATRIXORBITAL FTDI RANGE 0136
  "1b3d:0137", // MATRIXORBITAL FTDI RANGE 0137
  "1b3d:0138", // MATRIXORBITAL FTDI RANGE 0138
  "1b3d:0139", // MATRIXORBITAL FTDI RANGE 0139
  "1b3d:013a", // MATRIXORBITAL FTDI RANGE 013A
  "1b3d:013b", // MATRIXORBITAL FTDI RANGE 013B
  "1b3d:013c", // MATRIXORBITAL FTDI RANGE 013C
  "1b3d:013d", // MATRIXORBITAL FTDI RANGE 013D
  "1b3d:013e", // MATRIXORBITAL FTDI RANGE 013E
  "1b3d:013f", // MATRIXORBITAL FTDI RANGE 013F
  "1b3d:0140", // MATRIXORBITAL FTDI RANGE 0140
  "1b3d:0141", // MATRIXORBITAL FTDI RANGE 0141
  "1b3d:0142", // MATRIXORBITAL FTDI RANGE 0142
  "1b3d:0143", // MATRIXORBITAL FTDI RANGE 0143
  "1b3d:0144", // MATRIXORBITAL FTDI RANGE 0144
  "1b3d:0145", // MATRIXORBITAL FTDI RANGE 0145
  "1b3d:0146", // MATRIXORBITAL FTDI RANGE 0146
  "1b3d:0147", // MATRIXORBITAL FTDI RANGE 0147
  "1b3d:0148", // MATRIXORBITAL FTDI RANGE 0148
  "1b3d:0149", // MATRIXORBITAL FTDI RANGE 0149
  "1b3d:014a", // MATRIXORBITAL FTDI RANGE 014A
  "1b3d:014b", // MATRIXORBITAL FTDI RANGE 014B
  "1b3d:014c", // MATRIXORBITAL FTDI RANGE 014C
  "1b3d:014d", // MATRIXORBITAL FTDI RANGE 014D
  "1b3d:014e", // MATRIXORBITAL FTDI RANGE 014E
  "1b3d:014f", // MATRIXORBITAL FTDI RANGE 014F
  "1b3d:0150", // MATRIXORBITAL FTDI RANGE 0150
  "1b3d:0151", // MATRIXORBITAL FTDI RANGE 0151
  "1b3d:0152", // MATRIXORBITAL FTDI RANGE 0152
  "1b3d:0153", // MATRIXORBITAL MOUA
  "1b3d:0159", // MATRIXORBITAL FTDI RANGE 0159
  "1b3d:015a", // MATRIXORBITAL FTDI RANGE 015A
  "1b3d:015b", // MATRIXORBITAL FTDI RANGE 015B
  "1b3d:015c", // MATRIXORBITAL FTDI RANGE 015C
  "1b3d:015d", // MATRIXORBITAL FTDI RANGE 015D
  "1b3d:015e", // MATRIXORBITAL FTDI RANGE 015E
  "1b3d:015f", // MATRIXORBITAL FTDI RANGE 015F
  "1b3d:0160", // MATRIXORBITAL FTDI RANGE 0160
  "1b3d:0161", // MATRIXORBITAL FTDI RANGE 0161
  "1b3d:0162", // MATRIXORBITAL FTDI RANGE 0162
  "1b3d:0163", // MATRIXORBITAL FTDI RANGE 0163
  "1b3d:0164", // MATRIXORBITAL FTDI RANGE 0164
  "1b3d:0165", // MATRIXORBITAL FTDI RANGE 0165
  "1b3d:0166", // MATRIXORBITAL FTDI RANGE 0166
  "1b3d:0167", // MATRIXORBITAL FTDI RANGE 0167
  "1b3d:0168", // MATRIXORBITAL FTDI RANGE 0168
  "1b3d:0169", // MATRIXORBITAL FTDI RANGE 0169
  "1b3d:016a", // MATRIXORBITAL FTDI RANGE 016A
  "1b3d:016b", // MATRIXORBITAL FTDI RANGE 016B
  "1b3d:016c", // MATRIXORBITAL FTDI RANGE 016C
  "1b3d:016d", // MATRIXORBITAL FTDI RANGE 016D
  "1b3d:016e", // MATRIXORBITAL FTDI RANGE 016E
  "1b3d:016f", // MATRIXORBITAL FTDI RANGE 016F
  "1b3d:0170", // MATRIXORBITAL FTDI RANGE 0170
  "1b3d:0171", // MATRIXORBITAL FTDI RANGE 0171
  "1b3d:0172", // MATRIXORBITAL FTDI RANGE 0172
  "1b3d:0173", // MATRIXORBITAL FTDI RANGE 0173
  "1b3d:0174", // MATRIXORBITAL FTDI RANGE 0174
  "1b3d:0175", // MATRIXORBITAL FTDI RANGE 0175
  "1b3d:0176", // MATRIXORBITAL FTDI RANGE 0176
  "1b3d:0177", // MATRIXORBITAL FTDI RANGE 0177
  "1b3d:0178", // MATRIXORBITAL FTDI RANGE 0178
  "1b3d:0179", // MATRIXORBITAL FTDI RANGE 0179
  "1b3d:017a", // MATRIXORBITAL FTDI RANGE 017A
  "1b3d:017b", // MATRIXORBITAL FTDI RANGE 017B
  "1b3d:017c", // MATRIXORBITAL FTDI RANGE 017C
  "1b3d:017d", // MATRIXORBITAL FTDI RANGE 017D
  "1b3d:017e", // MATRIXORBITAL FTDI RANGE 017E
  "1b3d:017f", // MATRIXORBITAL FTDI RANGE 017F
  "1b3d:0180", // MATRIXORBITAL FTDI RANGE 0180
  "1b3d:0181", // MATRIXORBITAL FTDI RANGE 0181
  "1b3d:0182", // MATRIXORBITAL FTDI RANGE 0182
  "1b3d:0183", // MATRIXORBITAL FTDI RANGE 0183
  "1b3d:0184", // MATRIXORBITAL FTDI RANGE 0184
  "1b3d:0185", // MATRIXORBITAL FTDI RANGE 0185
  "1b3d:0186", // MATRIXORBITAL FTDI RANGE 0186
  "1b3d:0187", // MATRIXORBITAL FTDI RANGE 0187
  "1b3d:0188", // MATRIXORBITAL FTDI RANGE 0188
  "1b3d:0189", // MATRIXORBITAL FTDI RANGE 0189
  "1b3d:018a", // MATRIXORBITAL FTDI RANGE 018A
  "1b3d:018b", // MATRIXORBITAL FTDI RANGE 018B
  "1b3d:018c", // MATRIXORBITAL FTDI RANGE 018C
  "1b3d:018d", // MATRIXORBITAL FTDI RANGE 018D
  "1b3d:018e", // MATRIXORBITAL FTDI RANGE 018E
  "1b3d:018f", // MATRIXORBITAL FTDI RANGE 018F
  "1b3d:0190", // MATRIXORBITAL FTDI RANGE 0190
  "1b3d:0191", // MATRIXORBITAL FTDI RANGE 0191
  "1b3d:0192", // MATRIXORBITAL FTDI RANGE 0192
  "1b3d:0193", // MATRIXORBITAL FTDI RANGE 0193
  "1b3d:0194", // MATRIXORBITAL FTDI RANGE 0194
  "1b3d:0195", // MATRIXORBITAL FTDI RANGE 0195
  "1b3d:0196", // MATRIXORBITAL FTDI RANGE 0196
  "1b3d:0197", // MATRIXORBITAL FTDI RANGE 0197
  "1b3d:0198", // MATRIXORBITAL FTDI RANGE 0198
  "1b3d:0199", // MATRIXORBITAL FTDI RANGE 0199
  "1b3d:019a", // MATRIXORBITAL FTDI RANGE 019A
  "1b3d:019b", // MATRIXORBITAL FTDI RANGE 019B
  "1b3d:019c", // MATRIXORBITAL FTDI RANGE 019C
  "1b3d:019d", // MATRIXORBITAL FTDI RANGE 019D
  "1b3d:019e", // MATRIXORBITAL FTDI RANGE 019E
  "1b3d:019f", // MATRIXORBITAL FTDI RANGE 019F
  "1b3d:01a0", // MATRIXORBITAL FTDI RANGE 01A0
  "1b3d:01a1", // MATRIXORBITAL FTDI RANGE 01A1
  "1b3d:01a2", // MATRIXORBITAL FTDI RANGE 01A2
  "1b3d:01a3", // MATRIXORBITAL FTDI RANGE 01A3
  "1b3d:01a4", // MATRIXORBITAL FTDI RANGE 01A4
  "1b3d:01a5", // MATRIXORBITAL FTDI RANGE 01A5
  "1b3d:01a6", // MATRIXORBITAL FTDI RANGE 01A6
  "1b3d:01a7", // MATRIXORBITAL FTDI RANGE 01A7
  "1b3d:01a8", // MATRIXORBITAL FTDI RANGE 01A8
  "1b3d:01a9", // MATRIXORBITAL FTDI RANGE 01A9
  "1b3d:01aa", // MATRIXORBITAL FTDI RANGE 01AA
  "1b3d:01ab", // MATRIXORBITAL FTDI RANGE 01AB
  "1b3d:01ac", // MATRIXORBITAL FTDI RANGE 01AC
  "1b3d:01ad", // MATRIXORBITAL FTDI RANGE 01AD
  "1b3d:01ae", // MATRIXORBITAL FTDI RANGE 01AE
  "1b3d:01af", // MATRIXORBITAL FTDI RANGE 01AF
  "1b3d:01b0", // MATRIXORBITAL FTDI RANGE 01B0
  "1b3d:01b1", // MATRIXORBITAL FTDI RANGE 01B1
  "1b3d:01b2", // MATRIXORBITAL FTDI RANGE 01B2
  "1b3d:01b3", // MATRIXORBITAL FTDI RANGE 01B3
  "1b3d:01b4", // MATRIXORBITAL FTDI RANGE 01B4
  "1b3d:01b5", // MATRIXORBITAL FTDI RANGE 01B5
  "1b3d:01b6", // MATRIXORBITAL FTDI RANGE 01B6
  "1b3d:01b7", // MATRIXORBITAL FTDI RANGE 01B7
  "1b3d:01b8", // MATRIXORBITAL FTDI RANGE 01B8
  "1b3d:01b9", // MATRIXORBITAL FTDI RANGE 01B9
  "1b3d:01ba", // MATRIXORBITAL FTDI RANGE 01BA
  "1b3d:01bb", // MATRIXORBITAL FTDI RANGE 01BB
  "1b3d:01bc", // MATRIXORBITAL FTDI RANGE 01BC
  "1b3d:01bd", // MATRIXORBITAL FTDI RANGE 01BD
  "1b3d:01be", // MATRIXORBITAL FTDI RANGE 01BE
  "1b3d:01bf", // MATRIXORBITAL FTDI RANGE 01BF
  "1b3d:01c0", // MATRIXORBITAL FTDI RANGE 01C0
  "1b3d:01c1", // MATRIXORBITAL FTDI RANGE 01C1
  "1b3d:01c2", // MATRIXORBITAL FTDI RANGE 01C2
  "1b3d:01c3", // MATRIXORBITAL FTDI RANGE 01C3
  "1b3d:01c4", // MATRIXORBITAL FTDI RANGE 01C4
  "1b3d:01c5", // MATRIXORBITAL FTDI RANGE 01C5
  "1b3d:01c6", // MATRIXORBITAL FTDI RANGE 01C6
  "1b3d:01c7", // MATRIXORBITAL FTDI RANGE 01C7
  "1b3d:01c8", // MATRIXORBITAL FTDI RANGE 01C8
  "1b3d:01c9", // MATRIXORBITAL FTDI RANGE 01C9
  "1b3d:01ca", // MATRIXORBITAL FTDI RANGE 01CA
  "1b3d:01cb", // MATRIXORBITAL FTDI RANGE 01CB
  "1b3d:01cc", // MATRIXORBITAL FTDI RANGE 01CC
  "1b3d:01cd", // MATRIXORBITAL FTDI RANGE 01CD
  "1b3d:01ce", // MATRIXORBITAL FTDI RANGE 01CE
  "1b3d:01cf", // MATRIXORBITAL FTDI RANGE 01CF
  "1b3d:01d0", // MATRIXORBITAL FTDI RANGE 01D0
  "1b3d:01d1", // MATRIXORBITAL FTDI RANGE 01D1
  "1b3d:01d2", // MATRIXORBITAL FTDI RANGE 01D2
  "1b3d:01d3", // MATRIXORBITAL FTDI RANGE 01D3
  "1b3d:01d4", // MATRIXORBITAL FTDI RANGE 01D4
  "1b3d:01d5", // MATRIXORBITAL FTDI RANGE 01D5
  "1b3d:01d6", // MATRIXORBITAL FTDI RANGE 01D6
  "1b3d:01d7", // MATRIXORBITAL FTDI RANGE 01D7
  "1b3d:01d8", // MATRIXORBITAL FTDI RANGE 01D8
  "1b3d:01d9", // MATRIXORBITAL FTDI RANGE 01D9
  "1b3d:01da", // MATRIXORBITAL FTDI RANGE 01DA
  "1b3d:01db", // MATRIXORBITAL FTDI RANGE 01DB
  "1b3d:01dc", // MATRIXORBITAL FTDI RANGE 01DC
  "1b3d:01dd", // MATRIXORBITAL FTDI RANGE 01DD
  "1b3d:01de", // MATRIXORBITAL FTDI RANGE 01DE
  "1b3d:01df", // MATRIXORBITAL FTDI RANGE 01DF
  "1b3d:01e0", // MATRIXORBITAL FTDI RANGE 01E0
  "1b3d:01e1", // MATRIXORBITAL FTDI RANGE 01E1
  "1b3d:01e2", // MATRIXORBITAL FTDI RANGE 01E2
  "1b3d:01e3", // MATRIXORBITAL FTDI RANGE 01E3
  "1b3d:01e4", // MATRIXORBITAL FTDI RANGE 01E4
  "1b3d:01e5", // MATRIXORBITAL FTDI RANGE 01E5
  "1b3d:01e6", // MATRIXORBITAL FTDI RANGE 01E6
  "1b3d:01e7", // MATRIXORBITAL FTDI RANGE 01E7
  "1b3d:01e8", // MATRIXORBITAL FTDI RANGE 01E8
  "1b3d:01e9", // MATRIXORBITAL FTDI RANGE 01E9
  "1b3d:01ea", // MATRIXORBITAL FTDI RANGE 01EA
  "1b3d:01eb", // MATRIXORBITAL FTDI RANGE 01EB
  "1b3d:01ec", // MATRIXORBITAL FTDI RANGE 01EC
  "1b3d:01ed", // MATRIXORBITAL FTDI RANGE 01ED
  "1b3d:01ee", // MATRIXORBITAL FTDI RANGE 01EE
  "1b3d:01ef", // MATRIXORBITAL FTDI RANGE 01EF
  "1b3d:01f0", // MATRIXORBITAL FTDI RANGE 01F0
  "1b3d:01f1", // MATRIXORBITAL FTDI RANGE 01F1
  "1b3d:01f2", // MATRIXORBITAL FTDI RANGE 01F2
  "1b3d:01f3", // MATRIXORBITAL FTDI RANGE 01F3
  "1b3d:01f4", // MATRIXORBITAL FTDI RANGE 01F4
  "1b3d:01f5", // MATRIXORBITAL FTDI RANGE 01F5
  "1b3d:01f6", // MATRIXORBITAL FTDI RANGE 01F6
  "1b3d:01f7", // MATRIXORBITAL FTDI RANGE 01F7
  "1b3d:01f8", // MATRIXORBITAL FTDI RANGE 01F8
  "1b3d:01f9", // MATRIXORBITAL FTDI RANGE 01F9
  "1b3d:01fa", // MATRIXORBITAL FTDI RANGE 01FA
  "1b3d:01fb", // MATRIXORBITAL FTDI RANGE 01FB
  "1b3d:01fc", // MATRIXORBITAL FTDI RANGE 01FC
  "1b3d:01fd", // MATRIXORBITAL FTDI RANGE 01FD
  "1b3d:01fe", // MATRIXORBITAL FTDI RANGE 01FE
  "1b3d:01ff", // MATRIXORBITAL FTDI RANGE 01FF
  "1b91:0064", // TML USB SERIAL
  "1bc9:6001", // ALTI2 N3
  "1c0c:0102", // IONICS PLUGCOMPUTER
  "1cf1:0001", // DRESDENELEKTRONIK SENSORTERMINALBOARD
  "1cf1:0004", // DRESDENELEKTRONIK WIRELESSHANDHELDTERMINAL
  "1cf1:001c", // DRESDENELEKTRONIK DE RFNODE
  "1cf1:0022", // DRESDENELEKTRONIK LEVELSHIFTERSTICKLOWCOST
  "20b7:0713", // QIHARDWARE JTAGSERIAL
  "2100:9e52", // RTSYSTEMS SERIAL VX7
  "2100:9e54", // RTSYSTEMS CT29B
  "5050:0100", // PAPOUCH SB485
  "5050:0101", // PAPOUCH AP485
  "5050:0102", // PAPOUCH SB422
  "5050:0103", // PAPOUCH SB485 2
  "5050:0104", // PAPOUCH AP485 2
  "5050:0105", // PAPOUCH SB422 2
  "5050:0106", // PAPOUCH SB485S
  "5050:0107", // PAPOUCH SB485C
  "5050:0300", // PAPOUCH LEC
  "5050:0301", // PAPOUCH SB232
  "5050:0400", // PAPOUCH TMU
  "5050:0500", // PAPOUCH IRAMP
  "5050:0700", // PAPOUCH DRAK5
  "5050:0800", // PAPOUCH QUIDO8X8
  "5050:0900", // PAPOUCH QUIDO4X4
  "5050:0a00", // PAPOUCH QUIDO2X2
  "5050:0b00", // PAPOUCH QUIDO10X1
  "5050:0c00", // PAPOUCH QUIDO30X3
  "5050:0d00", // PAPOUCH QUIDO60X3
  "5050:0e00", // PAPOUCH QUIDO2X16
  "5050:0f00", // PAPOUCH QUIDO3X32
  "5050:1000", // PAPOUCH DRAK6
  "5050:8000", // PAPOUCH UPSUSB
  "5050:8001", // PAPOUCH MU
  "5050:8002", // PAPOUCH SIMUKEY
  "5050:8003", // PAPOUCH AD4USB
  "5050:8004", // PAPOUCH GMUX
  "5050:8005", // PAPOUCH GMSR
  "9e88:9e8f", // MARVELL SHEEVAPLUG
  "deee:0300", // EVOLUTION ER1
  "deee:0302", // EVOLUTION HYBRID
  "deee:0303", // EVOLUTION RCM4
]);

// Vendor requests.
const RESET = 0x00;
const MODEM_CTRL = 0x01;
const SET_FLOW_CTRL = 0x02;
const SET_BAUD_RATE = 0x03;
const SET_DATA = 0x04;
const GET_MODEM_STATUS = 0x05;
const SET_LATENCY_TIMER = 0x09;
const MODEM_DTR = 0x01;
const MODEM_RTS = 0x02;
const MODEM_DTR_CHANGES = 0x0100;
const MODEM_RTS_CHANGES = 0x0200;
const FLOW_RTS_CTS = 0x01;
const DATA_BREAK = 0x4000;
// The line's status, a packet's second byte.
const LINE_OVERRUN = 0x02;
const LINE_PARITY = 0x04;
const LINE_FRAMING = 0x08;
const LINE_BREAK = 0x10;
const LINE_SENT = 0x40;
/** The chip's latency timer (ms), and the most packets a read asks for. */
const LATENCY_MS = 16;
const READ_PACKETS = 8;

/** The chip, from bcdDevice (and whether it has a serial number: an FT232B without an EEPROM says 2.00, as an FT232A does), or the one it works as; null for the first chip of all (SIO), which takes no divisors. */
export function ftdiVariant(
  release: number,
  hasSerial: boolean,
): FtdiVariant | null {
  switch (release) {
    case 0x0200:
      return hasSerial ? "FT232A" : "FT232B";
    case 0x0400:
      return "FT232B";
    case 0x0500:
      return "FT2232D";
    case 0x0600:
      return "FT232R";
    case 0x0700:
    case 0x2800: // FT2233HP
    case 0x3000: // FT2232HP
      return "FT2232H";
    case 0x0800:
    case 0x2900: // FT4233HP
    case 0x3100: // FT4232HP
    case 0x3600: // FT4232HA
      return "FT4232H";
    case 0x0900:
    case 0x3200: // FT233HP
    case 0x3300: // FT232HP
      return "FT232H";
    case 0x1000:
      return "FT230X";
  }
  return release < 0x0200 ? null : "FT232R";
}

/** Chips whose requests name the port in wIndex's low byte (and put the divisor's top bits in its high byte). */
const multiPort = (v: FtdiVariant): boolean =>
  v === "FT2232D" ||
  v === "FT2232H" ||
  v === "FT4232H" ||
  v === "FT232H" ||
  v === "FT230X";

/** Chips with a 12 MHz clock besides the 3 MHz one (AN_120 4.4). */
const fastClock = (v: FtdiVariant): boolean =>
  v === "FT2232H" || v === "FT4232H" || v === "FT232H";

/** The code of each eighth (AN_120 4.3: 0, 1/8, 1/4, 3/8, 1/2, 5/8, 3/4, 7/8). */
const EIGHTHS = [0, 3, 2, 4, 1, 5, 6, 7];
/** The eighths the FT232A has (AN_120 3: 0, 1/8, 1/4, 1/2), and the others'. */
const EIGHTHS_232A = [0, 1, 2, 4];
const ALL_EIGHTHS = [0, 1, 2, 3, 4, 5, 6, 7];
/** The largest whole part a divisor has. */
const WHOLE_MAX = 0x3fff;

/**
 * SET_BAUD_RATE's divisor for `rate` (bits 13-0 the whole number, 16-14
 * the eighth's code, 17 the 12 MHz clock): the closest the chip has (AN_120
 * 3), or null if that isn't within 3% of it. A whole 1 takes only .0 and .5,
 * which are written as 0 and 1 (3 and 2 MBaud, or 12 and 8).
 */
export function ftdiDivisor(v: FtdiVariant, rate: number): number | null {
  const fast = fastClock(v) && rate >= 1200;
  const clock = fast ? 12_000_000 : 3_000_000;
  if (!(rate > 0)) return null;
  const whole = Math.min(Math.floor(clock / rate), WHOLE_MAX);
  let best = 0;
  for (const w of [whole, whole + 1])
    for (const e of v === "FT232A" ? EIGHTHS_232A : ALL_EIGHTHS) {
      if (w === 0 || w > WHOLE_MAX || (w === 1 && e !== 0 && e !== 4)) continue;
      const d = w * 8 + e;
      if (
        best === 0 ||
        Math.abs((clock * 8) / d - rate) < Math.abs((clock * 8) / best - rate)
      )
        best = d;
    }
  const actual = (clock * 8) / best;
  if (actual < rate * 0.97 || actual > rate * 1.03) return null;
  const value =
    best >> 3 === 1
      ? (best & 7) === 0
        ? 0
        : 1
      : (best >> 3) | (EIGHTHS[best & 7] << 14);
  return fast ? value | (1 << 17) : value;
}

class Ftdi implements Chip {
  readonly name: string;
  private breaking = false;
  private line: LineSettings | null = null;
  /** The last packet's line status. */
  private last = 0;

  constructor(
    private readonly usb: UsbDevice,
    private readonly variant: FtdiVariant,
    /** wIndex's low byte (0: the chip has one port, and wIndex is the divisor's top bits). */
    private readonly port: number,
    /** The bulk IN endpoint's packets, each with its status. */
    private readonly packet: number,
  ) {
    this.name = `FTDI ${variant}`;
  }

  private request(request: number, value: number, high = 0): Promise<void> {
    return this.usb.controlOut(
      VENDOR_OUT,
      request,
      value,
      (high << 8) | this.port,
    );
  }

  async start(): Promise<void> {
    // (An FT232A's is always 16 ms, as others' is until it's set: one that refuses it works too.)
    if (this.variant === "FT232A") return;
    await this.request(SET_LATENCY_TIMER, LATENCY_MS).catch((e: unknown) => {
      if (!(e instanceof UsbError) || e.status === "gone") throw e;
    });
  }

  async open(): Promise<void> {
    await this.request(RESET, 0);
    this.breaking = false;
    this.last = 0;
  }

  private data(line: LineSettings, breaking = this.breaking): number {
    if (line.dataBits !== 7 && line.dataBits !== 8)
      throw new RangeError(`${line.dataBits} data bits`);
    if (line.stopBits === 1.5) throw new RangeError("1.5 stop bits");
    return (
      line.dataBits |
      (parityCode(line) << 8) |
      (stopCode(line) << 11) |
      (breaking ? DATA_BREAK : 0)
    );
  }

  async setLine(line: LineSettings): Promise<void> {
    const divisor = ftdiDivisor(this.variant, line.rate);
    if (divisor === null)
      throw new RangeError(`${this.name} can't do ${line.rate} baud`);
    const data = this.data(line);
    const low = divisor & 0xffff;
    const high = divisor >>> 16;
    if (this.port !== 0) await this.request(SET_BAUD_RATE, low, high);
    else await this.usb.controlOut(VENDOR_OUT, SET_BAUD_RATE, low, high);
    await this.request(SET_DATA, data);
    await this.request(SET_FLOW_CTRL, 0, line.rtscts ? FLOW_RTS_CTS : 0);
    this.line = line;
  }

  async setModem(dtr: boolean, rts: boolean): Promise<void> {
    await this.request(
      MODEM_CTRL,
      MODEM_DTR_CHANGES |
        MODEM_RTS_CHANGES |
        (dtr ? MODEM_DTR : 0) |
        (rts ? MODEM_RTS : 0),
    );
  }

  async setBreak(on: boolean): Promise<void> {
    if (this.line === null) throw new Error("its line isn't set");
    await this.request(SET_DATA, this.data(this.line, on));
    this.breaking = on;
  }

  async empty(): Promise<boolean> {
    const s = await this.usb.controlIn(
      VENDOR_IN,
      GET_MODEM_STATUS,
      0,
      this.port,
      2,
    );
    return s.length < 2 || (s[1] & LINE_SENT) !== 0;
  }

  readSize(line: LineSettings, maxPacket: number): number {
    const bytes = ((line.rate / 10) * LATENCY_MS) / 1000;
    return (
      maxPacket *
      Math.min(READ_PACKETS, Math.max(1, Math.ceil(bytes / (maxPacket - 2))))
    );
  }

  unpack(bytes: Uint8Array): Received[] {
    const all: Received[] = [];
    const data = new Uint8Array(bytes.length);
    let from = 0;
    let to = 0;
    for (let at = 0; at + 2 <= bytes.length; at += this.packet) {
      const modem = bytes[at];
      const line = bytes[at + 1];
      const part = bytes.subarray(
        at + 2,
        Math.min(at + this.packet, bytes.length),
      );
      data.set(part, to);
      to += part.length;
      let news = line;
      if (part.length === 0) news &= ~this.last;
      else if (line & LINE_BREAK) {
        if (part[part.length - 1] === 0) to--;
        else news &= ~LINE_BREAK;
      }
      this.last = line;
      const events: LineEvent[] = [];
      if (news & LINE_OVERRUN) events.push("overrun");
      if (news & LINE_PARITY) events.push("parity");
      if (news & LINE_FRAMING) events.push("framing");
      if (news & LINE_BREAK) events.push("break");
      // (Packets nothing happened in are given as one.)
      const more = at + this.packet + 2 <= bytes.length;
      if (more && events.length === 0) continue;
      all.push({
        data: data.subarray(from, to),
        report: {
          status: {
            cts: (modem & 0x10) !== 0,
            dsr: (modem & 0x20) !== 0,
            ri: (modem & 0x40) !== 0,
            dcd: (modem & 0x80) !== 0,
          },
          events,
        },
      });
      from = to;
    }
    return all;
  }
}

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

export const ftdiDriver: Driver = {
  name: "ftdi",
  matches: [...IDS].map((id) => ({
    usb: {
      vendor: parseInt(id.slice(0, 4), 16),
      product: parseInt(id.slice(5), 16),
    },
  })),
  about: {
    title: "FTDI USB Serial Converter",
    manufacturer: "FTDI",
    class: "Ports",
  },
  probe(dev): DriverInstance | null {
    const link = dev.usb;
    if (link === null || link.interface === null) return null;
    const { device: usb, interface: iface } = link;
    const d = usb.descriptor;
    if (d === null || !IDS.has(usb.ids) || !hasBulkPair(iface)) return null;
    const quirks = quirksOf(
      FTDI_QUIRKS,
      FTDI_QUIRK_NAMES,
      "ftdi.quirks",
      d.vendor,
      d.product,
    );
    if (
      iface.number === 0 &&
      (quirks.has("jtag") ||
        (quirks.has("xds100") && usb.product.startsWith("XDS100V")))
    )
      return null;
    const variant = ftdiVariant(d.release, d.serialIndex !== 0);
    if (variant === null) {
      dev.problem = "ftdi: its chip (SIO) takes no divisors";
      return null;
    }
    const port = multiPort(variant) || iface.number > 0 ? 1 + iface.number : 0;
    const packet =
      endpointOf(iface, XFER_BULK, 0x80)?.maxPacket ??
      (usb.speed === "high" ? 512 : 64);
    const serial = new UsbSerial(
      usb,
      dev,
      iface,
      new Ftdi(usb, variant, port, packet),
      "ttyUSB",
      null,
    );
    const ready = serial.start().catch((e: unknown) => {
      serial.problem = `failed: ${message(e)}`;
      dev.problem = `ftdi: ${message(e)}`;
      print(`ftdi ${dev.name}: ${dev.problem}`);
    });
    return {
      status: () => serial.status(),
      remove: () => serial.stop(),
      ready,
    };
  },
};
