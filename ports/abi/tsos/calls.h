/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _TSOS_CALLS_H
#define _TSOS_CALLS_H

/* By number; ports/ABI.md has the rest. */
#define TSOS_CALL_exit 1
#define TSOS_CALL_fork 2
#define TSOS_CALL_exec 3
#define TSOS_CALL_wait 4
#define TSOS_CALL_get_pid 5
#define TSOS_CALL_get_ppid 6
#define TSOS_CALL_get_pgid 7
#define TSOS_CALL_set_pgid 8
#define TSOS_CALL_get_sid 9
#define TSOS_CALL_set_sid 10
#define TSOS_CALL_thread_create 11
#define TSOS_CALL_thread_exit 12
#define TSOS_CALL_thread_self 13
#define TSOS_CALL_yield 14
#define TSOS_CALL_atomic_wait 15
#define TSOS_CALL_atomic_notify 16
#define TSOS_CALL_get_id 17
#define TSOS_CALL_set_ids 18
#define TSOS_CALL_get_groups 19
#define TSOS_CALL_set_groups 20
#define TSOS_CALL_get_priority 21
#define TSOS_CALL_set_priority 22
#define TSOS_CALL_get_rlimit 23
#define TSOS_CALL_set_rlimit 24
#define TSOS_CALL_get_rusage 25
#define TSOS_CALL_umask 26
#define TSOS_CALL_thread_pointer 27
#define TSOS_CALL_thread_robust 28
#define TSOS_CALL_sysarch 29
#define TSOS_CALL_mmap 32
#define TSOS_CALL_munmap 33
#define TSOS_CALL_mprotect 34
#define TSOS_CALL_msync 35
#define TSOS_CALL_shm_open 36
#define TSOS_CALL_shm_unlink 37
#define TSOS_CALL_clock_get 40
#define TSOS_CALL_clock_set 41
#define TSOS_CALL_clock_resolution 42
#define TSOS_CALL_sleep 43
#define TSOS_CALL_timer_create 44
#define TSOS_CALL_timer_delete 45
#define TSOS_CALL_timer_set 46
#define TSOS_CALL_timer_get 47
#define TSOS_CALL_timer_overrun 48
#define TSOS_CALL_alarm 49
#define TSOS_CALL_kill 52
#define TSOS_CALL_thread_kill 53
#define TSOS_CALL_sigqueue 54
#define TSOS_CALL_sigaction 55
#define TSOS_CALL_sigmask 56
#define TSOS_CALL_sigpending 57
#define TSOS_CALL_sigsuspend 58
#define TSOS_CALL_sigwait 59
#define TSOS_CALL_sigaltstack 60
#define TSOS_CALL_signal_entry 61
#define TSOS_CALL_signal_return 62
#define TSOS_CALL_open 64
#define TSOS_CALL_close 65
#define TSOS_CALL_read 66
#define TSOS_CALL_write 67
#define TSOS_CALL_pread 68
#define TSOS_CALL_pwrite 69
#define TSOS_CALL_readv 70
#define TSOS_CALL_writev 71
#define TSOS_CALL_preadv 72
#define TSOS_CALL_pwritev 73
#define TSOS_CALL_seek 74
#define TSOS_CALL_truncate 75
#define TSOS_CALL_allocate 76
#define TSOS_CALL_stat 77
#define TSOS_CALL_access 78
#define TSOS_CALL_chmod 79
#define TSOS_CALL_chown 80
#define TSOS_CALL_utimens 81
#define TSOS_CALL_link 82
#define TSOS_CALL_unlink 83
#define TSOS_CALL_rename 84
#define TSOS_CALL_symlink 85
#define TSOS_CALL_readlink 86
#define TSOS_CALL_mkdir 87
#define TSOS_CALL_mknod 88
#define TSOS_CALL_getdents 89
#define TSOS_CALL_statvfs 90
#define TSOS_CALL_sync 91
#define TSOS_CALL_dup 92
#define TSOS_CALL_dup2 93
#define TSOS_CALL_fcntl 94
#define TSOS_CALL_pipe 95
#define TSOS_CALL_poll 96
#define TSOS_CALL_chdir 97
#define TSOS_CALL_getcwd 98
#define TSOS_CALL_ioctl 99
#define TSOS_CALL_mount 100
#define TSOS_CALL_unmount 101
#define TSOS_CALL_chroot 102
#define TSOS_CALL_tcgetattr 104
#define TSOS_CALL_tcsetattr 105
#define TSOS_CALL_tcflow 106
#define TSOS_CALL_tcflush 107
#define TSOS_CALL_tcdrain 108
#define TSOS_CALL_tcgetpgrp 109
#define TSOS_CALL_tcsetpgrp 110
#define TSOS_CALL_tcgetsid 111
#define TSOS_CALL_tcgetwinsize 112
#define TSOS_CALL_tcsetwinsize 113
#define TSOS_CALL_ttyname 114
#define TSOS_CALL_posix_openpt 115
#define TSOS_CALL_ptsname 116
#define TSOS_CALL_unlockpt 117
#define TSOS_CALL_socket 120
#define TSOS_CALL_socketpair 121
#define TSOS_CALL_bind 122
#define TSOS_CALL_listen 123
#define TSOS_CALL_accept 124
#define TSOS_CALL_connect 125
#define TSOS_CALL_getsockname 126
#define TSOS_CALL_getpeername 127
#define TSOS_CALL_sendto 128
#define TSOS_CALL_recvfrom 129
#define TSOS_CALL_sendmsg 130
#define TSOS_CALL_recvmsg 131
#define TSOS_CALL_getsockopt 132
#define TSOS_CALL_setsockopt 133
#define TSOS_CALL_shutdown 134
#define TSOS_CALL_sockatmark 135
#define TSOS_CALL_interfaces 136
#define TSOS_CALL_getpeereid 137
#define TSOS_CALL_interface_addresses 138
#define TSOS_CALL_getentropy 140
#define TSOS_CALL_uname 141
#define TSOS_CALL_sethostname 142
#define TSOS_CALL_system 143
#define TSOS_CALL_power 144

/* For the utimens call. */
#define TSOS_TIME_NOW (-1)
#define TSOS_TIME_OMIT (-2)

/* For the get_id call. */
#define TSOS_ID_ruid 0
#define TSOS_ID_euid 1
#define TSOS_ID_suid 2
#define TSOS_ID_rgid 3
#define TSOS_ID_egid 4
#define TSOS_ID_sgid 5

/* For the power call. */
#define TSOS_POWER_off 0
#define TSOS_POWER_restart 1

/* The signals that are the libc's. */
#define TSOS_SIGCANCEL 32
#define TSOS_SIGSETXID 33

#ifndef __ASSEMBLER__
/* For the timer_create call. */
struct timer_notify {
	int notify;
	int signo;
	int thread;
	long value;
};

/* For the thread_robust call. */
struct tsos_robust_list {
	void *list;
	long offset;
	void *pending;
};

/* For the system call. */
struct tsos_system {
	unsigned long memory;
	unsigned long memory_free;
	unsigned int processes;
	unsigned int runnable;
	unsigned int cpus;
};

/* For the interfaces call. */
struct tsos_interface {
	char name[16];
	unsigned int index;
	unsigned int flags;
	unsigned int mtu;
	unsigned int address;
	unsigned int prefix;
	unsigned int gateway;
	unsigned char mac[8];
	unsigned long rx_bytes;
	unsigned long rx_packets;
	unsigned long tx_bytes;
	unsigned long tx_packets;
};

/* For the interface_addresses call. */
struct tsos_interface_address {
	unsigned int index;
	unsigned int prefix;
	unsigned int scope_id;
	unsigned char address[16];
};
#endif

#endif /* _TSOS_CALLS_H */
