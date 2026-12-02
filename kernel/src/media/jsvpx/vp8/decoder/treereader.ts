// @ts-nocheck
import { vpx_read } from "@/media/jsvpx/vpx_dsp/bitreader.js";





function vp8_treed_read(r, t, p, p_off) {
    
    var i = 0;


        while ((i = t[ i + vpx_read(r, p[p_off + (i >> 1)])]) > 0) {}




    return (-i) | 0;
}
export default vp8_treed_read;
