# Built in Mesa's tree, as src/intel/yardstick (build.sh).
executable(
  'xe2c',
  files('xe2c.c'),
  dependencies : [idep_nir, idep_vtn, idep_mesautil, idep_intel_dev,
                  idep_intel_compiler_brw, idep_intel_compiler_jay],
  include_directories : [inc_include, inc_src, inc_intel],
  c_args : [no_override_init_args],
)

executable(
  'xe2decode',
  files('xe2decode.c'),
  dependencies : [dep_expat, dep_zlib, idep_mesautil, idep_intel_dev,
                  idep_libintel_common, idep_intel_decoder_gen],
  include_directories : [inc_include, inc_src, inc_intel],
  c_args : [no_override_init_args],
)
