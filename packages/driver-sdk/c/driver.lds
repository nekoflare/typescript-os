/* A driver's file is a relocatable object (ld -r) without debug information,
   which stays in NAME.sys.debug: LLD's --strip-debug does nothing with -r. */
SECTIONS
{
    /DISCARD/ : { *(.debug*) *(.comment) *(.note.GNU-stack) }
}
