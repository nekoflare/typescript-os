// QEMU's fw_cfg (fw_cfg.c), where the device tree has one.
#ifndef JSOS_FW_CFG_H
#define JSOS_FW_CFG_H

// Whether the file `name` ("opt/jsos/exit") holds exactly `value`: the
// platform's exit asks how QEMU wants to be ended.
int jsos_fw_cfg_flag(const char *name, const char *value);

#endif
