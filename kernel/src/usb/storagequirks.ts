// What's off about USB storage devices, by their IDs, as storage.ts sees
// to it (the usbstorage.quirks= boot option adds to the table: "0781:5581:
// notur+nosynccache"). Most are of a transport or command set that the
// interface descriptor doesn't say, or says wrong (cameras, card readers,
// old bridges), and of commands that hang them or that they get wrong.
// The table is derived from FreeBSD's (BSD-2-Clause: ./NOTICES.md).

/** What's off about a storage device. */
export type StorageQuirk =
  /** Its transport is Bulk-Only, CB or CBI, whatever its interface says (and not UAS). */
  | "bulkonly"
  | "cb"
  | "cbi"
  /** Its commands are SCSI's, ATAPI's (12 bytes), UFI's or RBC's, whatever its subclass says. */
  | "scsi"
  | "atapi"
  | "ufi"
  | "rbc"
  /** GET MAX LUN isn't asked (it has one logical unit, and may hang on it). */
  | "nogetmaxlun"
  /** No TEST UNIT READY: START STOP UNIT is sent in its place (nothing, with nostartstop). */
  | "notur"
  /** No SYNCHRONIZE CACHE (it hangs, or fails, on it). */
  | "nosynccache"
  /** No INQUIRY: it's taken for a removable disk. */
  | "noinquiry"
  /** No START STOP UNIT: it's taken as done. */
  | "nostartstop"
  /** Its CSWs' residue is wrong: the bytes that came count. */
  | "ignoreresidue"
  /** Its CSWs' signature is wrong (Olympus's, or a CBW's), and taken. */
  | "cswsignature"
  /** READ CAPACITY says how many blocks there are, not the last one. */
  | "capacityoffbyone"
  /** Its RBC commands are 12 bytes. */
  | "pad12"
  /** A vendor request first (Shuttle's bridges, SigmaTel's), whose answer doesn't matter. */
  | "shuttle"
  /** Its Bulk-Only or CB setting is alternate setting 1. */
  | "altsetting1"
  /** It isn't storage at all: it's left alone. */
  | "ignore"
  /** REQUEST SENSE doesn't clear its unit attentions: one that fails an INQUIRY is taken as passed. */
  | "stickyua"
  /** A CD of its own driver, until that's ejected (it comes back as what it is: a wireless adapter). */
  | "eject";

export const STORAGE_QUIRK_NAMES: readonly StorageQuirk[] = [
  "bulkonly",
  "cb",
  "cbi",
  "scsi",
  "atapi",
  "ufi",
  "rbc",
  "nogetmaxlun",
  "notur",
  "nosynccache",
  "noinquiry",
  "nostartstop",
  "ignoreresidue",
  "cswsignature",
  "capacityoffbyone",
  "pad12",
  "shuttle",
  "altsetting1",
  "ignore",
  "stickyua",
  "eject",
];

export const STORAGE_QUIRKS: Readonly<Record<string, readonly StorageQuirk[]>> =
  {
    "0d7d:1300": ["bulkonly", "scsi", "ignoreresidue"], // Add-On Attache
    "0d7d:1400": ["bulkonly", "scsi", "ignoreresidue"], // Add-On A256MB
    "0d7d:1420": ["bulkonly", "scsi", "ignoreresidue"], // Add-On DiskPro 512
    "0bf6:a001": ["bulkonly", "scsi"], // Addonics Cable 205
    "08ca:2011": ["bulkonly", "scsi"], // Aiptek PocketCam 3M
    "058f:9361": ["bulkonly", "scsi", "nogetmaxlun"], // Alcor UMCR-9361
    "1005:b113": ["notur", "nosynccache"], // Apacer HT202
    "0a17:0004": ["bulkonly", "scsi", "noinquiry"], // Pentax Optio 230
    "0a17:0006": ["bulkonly", "scsi", "noinquiry"], // Pentax Optio 330
    "0a17:*": ["stickyua"], // Pentax (Asahi Optical)
    "14af:af01": ["nosynccache"], // ATP EUSB
    "050d:0115": ["bulkonly", "scsi"], // Belkin USB2SCSI
    "07cf:1001": ["cb", "scsi", "noinquiry"], // Casio QV camera
    "1065:2136": ["bulkonly", "scsi"], // CCYU ED1064
    "07f7:011e": ["bulkonly", "scsi", "nostartstop", "ignoreresidue"], // Century EX35QUAT
    "041e:4106:0001-ffff": ["bulkonly", "scsi", "capacityoffbyone"], // Creative Nomad
    "041e:3295": ["noinquiry"], // Creative Stage SE Mini
    "04b4:6830": ["nogetmaxlun", "nosynccache"], // Cypress XX6830XX
    "13fe:1e20": ["nosynccache"], // Emtec Dane-Elec 4 GB
    "1019:0c55": ["bulkonly", "scsi"], // Desknote UCR-61S2B
    "0c0b:a109": ["scsi", "nogetmaxlun"], // DMI CF/SM reader
    "13fe:2240": ["nosynccache"], // Emtec RUF2-PS
    "04b8:0601": ["cb", "scsi", "noinquiry"], // Epson Stylus Photo 875DC
    "04b8:0602": ["bulkonly", "scsi", "nogetmaxlun"], // Epson Stylus Photo 895
    "090c:1132": ["bulkonly", "scsi"], // Feiya 5-in-1 reader
    "090c:6200": ["nosynccache"], // Feiya Elango
    "07ab:fc01": ["scsi"], // Freecom DVD
    "04cb:0100": ["cbi", "atapi", "nosynccache", "stickyua"], // Fuji Photo storage
    "091e:23c0": ["noinquiry"], // Garmin Dakota 20
    "091e:086d": ["noinquiry"], // Garmin Forerunner 230
    "091e:2459": ["noinquiry"], // Garmin GPSMAP 62s
    "091e:26c8": ["noinquiry"], // Garmin Edge Touring Plus
    "091e:0d8a": ["noinquiry"], // Garmin Instinct Solar
    "05e3:0702": [
      "bulkonly",
      "scsi",
      "nosynccache",
      "nostartstop",
      "ignoreresidue",
    ], // Genesys Logic GL641USB2IDE
    "05e3:0701": ["bulkonly", "atapi", "nostartstop", "ignoreresidue"], // Genesys Logic GL641USB2IDE
    "05e3:0700": ["bulkonly", "scsi", "nostartstop", "ignoreresidue"], // Genesys Logic GL641USB
    "05e3:0760": ["bulkonly", "scsi", "cswsignature"], // Genesys Logic GL641USB
    "05e3:0732": ["noinquiry", "stickyua"], // Genesys Logic GL3220
    "0693:0005": ["bulkonly", "scsi"], // Hagiwara FlashGate
    "0693:0002": ["bulkonly", "scsi"], // Hagiwara FlashGate SmartMedia
    "04a4:0004": ["cb", "scsi"], // Hitachi DZ-MV100A camcorder
    "04a4:001e": ["cbi", "atapi", "noinquiry"], // Hitachi DVD camcorder
    "03f0:0307": ["atapi"], // HP CD-Writer 4E
    "03f0:0207": ["cbi", "atapi", "notur", "nostartstop"], // HP CD-Writer 8200
    "12d1:1f01": ["nogetmaxlun", "noinquiry"], // Huawei E3372, as storage
    "149a:2107": ["bulkonly", "scsi", "cswsignature"], // Imagination DBX1
    "05ab:081a": ["cb", "atapi", "notur", "nostartstop", "altsetting1"], // In-System USB cable
    "05ab:0031": ["cb", "rbc"], // In-System ATAPI bridge
    "05ab:5701": ["cb", "rbc"], // In-System storage bridge
    "04bb:0204": ["bulkonly", "scsi"], // I-O Data IU-CD2
    "04bb:0206": ["bulkonly", "scsi"], // I-O Data DVR-UEH8
    "059b:0001": ["bulkonly", "scsi", "notur"], // Iomega Zip 100
    "152d:3569": ["nogetmaxlun"], // JMicron JMS566
    "152d:0567": ["nogetmaxlun"], // JMicron JMS567
    "152d:2338": ["bulkonly", "scsi", "nosynccache"], // JMicron JM20337
    "0951:162b": ["noinquiry"], // Kingston HyperX 3.0
    "0951:1666": ["nosynccache"], // Kingston DataTraveler 3.0
    "0482:0105": ["bulkonly", "scsi", "noinquiry"], // Kyocera Finecam L3
    "0482:0100": ["cb", "atapi", "noinquiry"], // Kyocera Finecam S3x
    "0482:0101": ["cb", "atapi", "noinquiry"], // Kyocera Finecam S4
    "0482:0103": ["bulkonly", "scsi", "noinquiry"], // Kyocera Finecam S5
    "059f:a601": ["cb", "rbc"], // LaCie disk
    "05dc:b002": ["bulkonly", "scsi", "noinquiry"], // Lexar CF reader
    "05dc:0001": ["scsi"], // Lexar JumpShot
    "05dc:a833": ["noinquiry"], // Lexar JumpDrive
    "0789:0033": ["scsi"], // Logitec LDR-H443SU2
    "0789:00b3": ["bulkonly", "scsi"], // Logitec LDR-H443U2
    "0492:0140": ["bulkonly", "scsi", "nosynccache", "noinquiry"], // Meizu M6 SL
    "0411:001c": ["bulkonly", "scsi", "nostartstop", "ignoreresidue"], // Melco DUB-PxxG
    "07af:0006": ["cb", "scsi", "notur", "nostartstop"], // Microtech dPCM
    "0634:0655": ["nosynccache"], // Micron RealSSD
    "07af:0004": ["bulkonly", "scsi"], // Microtech SCSI (DB25)
    "07af:0005": ["bulkonly", "scsi"], // Microtech SCSI (HD50)
    "0686:4017": ["scsi"], // Minolta E223
    "0686:4011": ["bulkonly", "scsi"], // Minolta F300
    "03ee:0000": ["cb", "atapi"], // Mitsumi CD-R/RW
    "22b8:4810": ["bulkonly", "scsi", "nogetmaxlun"], // Motorola E398
    "1cae:*": ["nosynccache"], // MPMan
    "08ec:0010": [
      "bulkonly",
      "scsi",
      "nogetmaxlun",
      "ignoreresidue",
      "stickyua",
    ], // M-Systems DiskOnKey
    "08ec:0011": ["bulkonly", "atapi"], // M-Systems DiskOnKey
    "04cf:8818": ["nosynccache", "ignoreresidue"], // Myson Heden
    "0aec:3260": ["bulkonly", "scsi"], // Neodio ND3260
    "0dd8:1060": ["bulkonly", "scsi", "noinquiry"], // Netac CF reader
    "0dd8:0003": ["bulkonly", "scsi", "ignoreresidue"], // Netac OnlyDisk
    "0525:a140": ["atapi", "noinquiry"], // NetChip Clik! 40
    "0525:a4a5": ["nosynccache"], // NetChip PocketBook
    "04b0:041a": ["bulkonly", "scsi"], // Nikon D300
    "2537:1081": ["noinquiry", "stickyua"], // Norelsys NS1081
    "07b4:0102": [
      "bulkonly",
      "scsi",
      "nogetmaxlun",
      "notur",
      "nosynccache",
      "cswsignature",
    ], // Olympus C-1, E-1
    "07b4:0105": ["nogetmaxlun"], // Olympus C-700
    "07b4:0118": ["nogetmaxlun", "notur", "nosynccache", "nostartstop"], // Olympus E-330
    "07b4:012c": ["nogetmaxlun", "notur", "nosynccache", "nostartstop"], // Olympus E-PM1
    "07b4:012e": ["nogetmaxlun", "notur", "nosynccache", "nostartstop"], // Olympus E-M1
    "07c4:0400": ["bulkonly", "scsi", "nogetmaxlun", "nosynccache"], // OnSpec SDS Hotfind-D
    "07c4:a001": ["scsi"], // OnSpec CF/MS reader
    "07c4:a109": ["scsi"], // OnSpec CF/SM reader
    "07c4:a005": ["scsi"], // OnSpec CF/SM reader
    "07c4:a006": ["scsi"], // OnSpec CF/SM reader
    "07c4:a000": ["scsi"], // OnSpec MDCFE-B CF reader
    "07c4:a103": ["scsi", "noinquiry"], // OnSpec MDSM-B reader
    "07c4:a003": ["scsi"], // OnSpec reader
    "07c4:a400": ["bulkonly", "atapi", "nogetmaxlun", "noinquiry"], // OnSpec UCF-100
    "55aa:a103": ["scsi", "nogetmaxlun"], // OnSpec ImageMate SDDR-55
    "04da:0d01": ["bulkonly", "atapi", "nogetmaxlun"], // Panasonic KXL-840AN
    "04da:0d0a": ["bulkonly", "scsi"], // Panasonic KXL-CB20AN
    "04da:0d0e": ["bulkonly", "scsi"], // Panasonic KXL-CB35AN
    "04da:0901": ["ufi"], // Panasonic LS-120 camera
    "093b:0011": ["bulkonly", "scsi", "notur"], // Plextor PlexWriter 40/12/40U
    "154b:0010": ["bulkonly", "scsi", "nostartstop", "ignoreresidue"], // PNY Attache
    "067b:2506": ["nosynccache"], // Prolific PL2506
    "19d2:1420": ["nogetmaxlun", "noinquiry"], // ZTE MF730M
    "148f:2878:0001": ["ignore"], // Ralink RT2878's driver disc
    "0bda:1a2b": ["eject"], // Realtek RTL8821CU's driver CD
    "0839:000a": ["bulkonly", "scsi", "noinquiry"], // Samsung Digimax 410
    "0781:0001": ["cb", "scsi", "capacityoffbyone"], // SanDisk ImageMate SDDR-05a
    "0781:0200": ["scsi", "nogetmaxlun", "capacityoffbyone"], // SanDisk ImageMate SDDR-09
    "0781:0100": ["cb", "scsi", "capacityoffbyone"], // SanDisk ImageMate SDDR-12
    "0781:7100": ["bulkonly", "scsi", "nosynccache", "ignoreresidue"], // SanDisk Cruzer Mini 128 MB
    "0781:7104": ["bulkonly", "scsi", "ignoreresidue"], // SanDisk Cruzer Mini 256 MB
    "0781:7112": ["bulkonly", "scsi", "ignoreresidue"], // SanDisk Cruzer Micro 128 MB
    "0781:7113": ["bulkonly", "scsi", "ignoreresidue"], // SanDisk Cruzer Micro 256 MB
    "0781:5581": ["notur", "nosynccache"], // SanDisk Ultra
    "0781:0002": ["bulkonly", "scsi", "capacityoffbyone"], // SanDisk ImageMate SDDR-31
    "0781:b6ba": ["nogetmaxlun", "nosynccache"], // SanDisk ImageMate SDDR-289
    "04ce:0002": ["bulkonly", "atapi", "noinquiry"], // ScanLogic SL11R
    "04e6:0001": ["cbi", "atapi", "notur", "nostartstop", "shuttle"], // Shuttle E-USB bridge
    "04e6:0101": ["cb", "atapi"], // Shuttle CD-RW
    "04e6:000a": ["cb", "atapi"], // Shuttle CF reader
    "04e6:0009": ["cb", "atapi"], // Shuttle E-USB ATAPI bridge
    "04e6:0005": ["scsi"], // Shuttle CF/SM reader
    "04e6:0002": ["bulkonly", "scsi"], // Shuttle E-USB SCSI bridge
    "04e6:0007": ["cb", "scsi"], // Shuttle HiFD
    "04e6:0003": ["scsi", "nogetmaxlun"], // Shuttle ImageMate SDDR-09
    "04e6:0006": ["cb", "scsi"], // Shuttle Zio! MMC
    "066f:8008": ["bulkonly", "scsi", "shuttle"], // SigmaTel i-Bead 100
    "07cc:0330": ["bulkonly", "scsi", "ignoreresidue"], // SIIG WinterReader
    "0d96:410a": ["bulkonly", "scsi", "noinquiry"], // Skanhex MD 7425
    "0d96:5200": ["bulkonly", "scsi", "noinquiry"], // Skanhex SX-520z
    "0e39:1700": ["noinquiry"], // Smart G2 memory key
    "054c:0010": ["cb", "rbc"], // Sony DSC cameras
    "054c:0010:0500": ["pad12"],
    "054c:0010:0600": ["pad12"],
    "054c:002e": ["cb", "rbc"], // Sony Handycam
    "054c:002e:0500": ["pad12"],
    "054c:006d": ["bulkonly", "scsi", "noinquiry"], // Sony Clie Memory Stick
    "054c:0032": ["cb", "rbc"], // Sony MSC
    "054c:0069": ["cb", "ufi"], // Sony Memory Stick MSC-U03
    "054c:0025": ["bulkonly", "scsi", "nogetmaxlun"], // Sony Network Walkman NW-MS7
    "054c:0058": ["bulkonly", "scsi", "noinquiry"], // Sony Clie PEG-N760C
    "054c:002d": ["bulkonly", "scsi", "nogetmaxlun"], // Sony MSAC-US1
    "054c:002b": ["bulkonly", "scsi"], // Sony portable disk
    "14cd:6600": ["nosynccache", "ignoreresidue"], // Super Top IDE bridge
    "14cd:121c": ["notur", "nosynccache"], // Super Top flash drive
    "0436:0005": ["scsi"], // Tauga CameraMate
    "0644:0000": ["cb", "ufi"], // TEAC FD-05PUB
    "071b:3203": ["notur", "nosynccache"], // Teclast TL-C300
    "0930:6545": ["nosynccache"], // Toshiba TransMemory
    "0a16:8888": ["bulkonly", "scsi", "noinquiry"], // Trek memory key
    "0a16:9988": ["bulkonly", "atapi", "ignoreresidue"], // Trek ThumbDrive 8 MB
    "090a:1100": ["cb", "ufi"], // Trumpion C3310
    "090a:1200": ["rbc"], // Trumpion MP3 player
    "090a:1001": ["scsi"], // Trumpion T33520
    "126f:1325": ["bulkonly", "scsi"], // TwinMOS Memory Disk IV
    "18a5:0243": ["ignoreresidue"], // Verbatim Store 'n' Go
    "040d:6204": ["bulkonly", "scsi", "nosynccache"], // VIA USB 2.0 IDE bridge
    "2109:0700": ["nosynccache"], // VIA Labs USB 3.0 SATA bridge
    "2109:0701": ["noinquiry"], // VIA Labs VL701
    "0636:0003": ["bulkonly", "scsi", "noinquiry"], // Vivitar 35xx
    "1058:0200": ["bulkonly", "scsi", "nostartstop", "ignoreresidue"], // Western Digital Combo
    "1058:0400": ["bulkonly", "scsi", "nostartstop", "ignoreresidue"], // Western Digital external disk
    "1058:0901": ["bulkonly", "scsi", "nosynccache"], // Western Digital My Book
    "1058:0746": ["nosynccache"], // Western Digital My Passport
    "1058:0748": ["nosynccache"], // Western Digital My Passport
    "1058:074a": ["nosynccache"], // Western Digital My Passport
    "1058:074c": ["nosynccache"], // Western Digital My Passport
    "1058:074e": ["nosynccache"], // Western Digital My Passport
    "1058:07a6": ["nosynccache"], // Western Digital My Passport
    "1058:07a8": ["nosynccache"], // Western Digital My Passport
    "1058:07aa": ["nosynccache"], // Western Digital My Passport
    "1058:07ac": ["nosynccache"], // Western Digital My Passport
    "1058:07ae": ["nosynccache"], // Western Digital My Passport
    "1058:0741": ["nosynccache"], // Western Digital My Passport
    "1058:070a": ["nosynccache"], // Western Digital My Passport Essential
    "1058:071a": ["nosynccache"], // Western Digital My Passport Essential
    "1058:0730": ["nosynccache"], // Western Digital My Passport Essential
    "1058:0732": ["nosynccache"], // Western Digital My Passport Essential
    "1058:0740": ["nosynccache"], // Western Digital My Passport Essential
    "1058:0742": ["nosynccache"], // Western Digital My Passport Essential
    "1058:0750": ["nosynccache"], // Western Digital My Passport Essential
    "1058:0752": ["nosynccache"], // Western Digital My Passport Essential
    "1058:07a0": ["nosynccache"], // Western Digital My Passport Essential
    "1058:07a2": ["nosynccache"], // Western Digital My Passport Essential
    "1058:0743": ["notur"], // Western Digital My Passport Ultra
    "0ed1:6660": ["bulkonly", "scsi", "noinquiry"], // Winmax Flash 64 MC
    "094f:05fc": ["bulkonly", "scsi", "nostartstop", "ignoreresidue"], // Yano FW800HD
    "094f:0101": ["cbi", "atapi"], // Yano U640MO
    // Y-E Data's FlashBuster-U: before 0.80 its interrupt endpoint can't be relied on.
    "057b:0000": ["ufi", "stickyua"],
    "057b:0000:0000-007f": ["cb", "notur"],
    "057b:0000:0080": ["cbi", "notur"],
    "057b:0000:0081-ffff": ["cbi"],
    "0595:4343": ["cb", "atapi"], // Zoran EX20 DSC
  };
