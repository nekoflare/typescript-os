// @ts-nocheck






function CLAMP_255(x) {
    return Math.min(Math.max(x, 0), 255);
}

var cospi8sqrt2minus1 = 20091;
var sinpi8sqrt2 = 35468; // (<<15 + 2700)
var output = new Int16Array(16);
var output_32 = new Uint32Array(output.buffer);
var output_32_i = new Int32Array(output.buffer);
output.data_32 = output_32;
output.data_32_i = output_32_i;
//
//vp8_short_inv_walsh4x4_c
function vp8_short_inv_walsh4x4_c(input, input_off, mb_dqcoeff_ptr) {

    //var mb_dqcoeff_ptr = input_off;

    var output_off = 0;
    var i;
    var a1, b1, c1, d1;
    var a2, b2, c2, d2;
    var ip = input;
    var ip_off = input_off;
    var op = output;
    var op_off = 0;

    var ip0 = 0;
    var ip1 = 0;
    var ip2 = 0;
    var ip3 = 0;
    var ip12 = 0;
    var ip8 = 0;
    var ip4 = 0;

    for (i = 0; i < 4; i++)
    {
        ip0 = ip[ip_off];
        ip4 = ip[ip_off + 4];
        ip8 = ip[ip_off + 8];
        ip12 = ip[ip_off + 12];


        a1 = (ip0 + ip12) | 0;
        b1 = (ip4 + ip8) | 0;
        c1 = (ip4 - ip8) | 0;
        d1 = (ip0 - ip12) | 0;

        op[op_off] = a1 + b1;
        op[op_off + 4] = c1 + d1;
        op[op_off + 8] = a1 - b1;
        op[op_off + 12] = d1 - c1;
        ip_off++;
        op_off++;
    }


    
    ip = output;
    ip_off = output_off;
    op = output;
    op_off = output_off;

    var data_32 = ip.data_32;
    var ip_32 = 0;
/*
    for (i = 0; i < 4; i++)
    {

        ip_32 = data_32[ip_off >> 1];
        ip1 = ((ip_32 >> 16));
        ip0 = ((ip_32 << 16) >> 16);
        
        ip_32 = data_32[(ip_off + 2) >> 1];
        ip3 = ((ip_32 >> 16));
        ip2 = ((ip_32 << 16) >> 16);
        
        a1 = ip0 + ip3;
        b1 = ip1 + ip2;
        c1 = ip1 - ip2;
        d1 = ip0 - ip3;

        a2 = a1 + b1;
        b2 = c1 + d1;
        c2 = a1 - b1;
        d2 = d1 - c1;

        output_32[op_off >> 1] = ((a2 + 3) >> 3) & 0xFFFF | (((b2 + 3) >> 3) << 16);
        output_32[(op_off + 2) >> 1] = ((c2 + 3) >> 3) & 0xFFFF | (((d2 + 3) >> 3) << 16);


        ip_off += 4;
        op_off += 4;
    }*/
    var output_off_32 = op_off >> 1;
    var ip_off_32 = ip_off >> 1;
    //Loop 1
    ip_32 = data_32[ip_off_32];
    ip1 = ((ip_32 >> 16));
    ip0 = ((ip_32 << 16) >> 16);

    ip_32 = data_32[ip_off_32 + 1];
    ip3 = ((ip_32 >> 16));
    ip2 = ((ip_32 << 16) >> 16);

    a1 = ip0 + ip3;
    b1 = ip1 + ip2;
    c1 = ip1 - ip2;
    d1 = ip0 - ip3;

    a2 = a1 + b1;
    b2 = c1 + d1;
    c2 = a1 - b1;
    d2 = d1 - c1;

    output_32[output_off_32] = ((a2 + 3) >> 3) & 0xFFFF | (((b2 + 3) >> 3) << 16);
    output_32[output_off_32 + 1] = ((c2 + 3) >> 3) & 0xFFFF | (((d2 + 3) >> 3) << 16);



    //Loop 2
    ip_32 = data_32[ip_off_32 + 2];
    ip1 = ((ip_32 >> 16));
    ip0 = ((ip_32 << 16) >> 16);

    ip_32 = data_32[ip_off_32 + 3];
    ip3 = ((ip_32 >> 16));
    ip2 = ((ip_32 << 16) >> 16);

    a1 = ip0 + ip3;
    b1 = ip1 + ip2;
    c1 = ip1 - ip2;
    d1 = ip0 - ip3;

    a2 = a1 + b1;
    b2 = c1 + d1;
    c2 = a1 - b1;
    d2 = d1 - c1;

    output_32[output_off_32 + 2] = ((a2 + 3) >> 3) & 0xFFFF | (((b2 + 3) >> 3) << 16);
    output_32[output_off_32 + 3] = ((c2 + 3) >> 3) & 0xFFFF | (((d2 + 3) >> 3) << 16);




    //Loop 3
    ip_32 = data_32[ip_off_32 + 4];
    ip1 = ((ip_32 >> 16));
    ip0 = ((ip_32 << 16) >> 16);

    ip_32 = data_32[ip_off_32 + 5];
    ip3 = ((ip_32 >> 16));
    ip2 = ((ip_32 << 16) >> 16);

    a1 = ip0 + ip3;
    b1 = ip1 + ip2;
    c1 = ip1 - ip2;
    d1 = ip0 - ip3;

    a2 = a1 + b1;
    b2 = c1 + d1;
    c2 = a1 - b1;
    d2 = d1 - c1;

    output_32[output_off_32 + 4] = ((a2 + 3) >> 3) & 0xFFFF | (((b2 + 3) >> 3) << 16);
    output_32[output_off_32 + 5] = ((c2 + 3) >> 3) & 0xFFFF | (((d2 + 3) >> 3) << 16);



    //loop 4
    ip_32 = data_32[ip_off_32 + 6];
    ip1 = ((ip_32 >> 16));
    ip0 = ((ip_32 << 16) >> 16);

    ip_32 = data_32[ip_off_32 + 7];
    ip3 = ((ip_32 >> 16));
    ip2 = ((ip_32 << 16) >> 16);

    a1 = ip0 + ip3;
    b1 = ip1 + ip2;
    c1 = ip1 - ip2;
    d1 = ip0 - ip3;

    a2 = a1 + b1;
    b2 = c1 + d1;
    c2 = a1 - b1;
    d2 = d1 - c1;

    output_32[output_off_32 + 6] = ((a2 + 3) >> 3) & 0xFFFF | (((b2 + 3) >> 3) << 16);
    output_32[output_off_32 + 7] = ((c2 + 3) >> 3) & 0xFFFF | (((d2 + 3) >> 3) << 16);



    //var mb_dqcoeff = input;

    //for (i = 0; i < 16; i++) {
        //coeffs[coeffs_off + i * 16] = y2[i]; //no y2_off need
      //  input[mb_dqcoeff_ptr + (i << 4)] = output[i];
    //}
    input[mb_dqcoeff_ptr + 0] = output[0];
    input[mb_dqcoeff_ptr + 16] = output[1];
    input[mb_dqcoeff_ptr + 32] = output[2];
    input[mb_dqcoeff_ptr + 48] = output[3];
    input[mb_dqcoeff_ptr + 64] = output[4];
    input[mb_dqcoeff_ptr + 80] = output[5];
    input[mb_dqcoeff_ptr + 96] = output[6];
    input[mb_dqcoeff_ptr + 112] = output[7];
    input[mb_dqcoeff_ptr + 128] = output[8];
    input[mb_dqcoeff_ptr + 144] = output[9];
    input[mb_dqcoeff_ptr + 160] = output[10];
    input[mb_dqcoeff_ptr + 176] = output[11];
    input[mb_dqcoeff_ptr + 192] = output[12];
    input[mb_dqcoeff_ptr + 208] = output[13];
    input[mb_dqcoeff_ptr + 224] = output[14];
    input[mb_dqcoeff_ptr + 240] = output[15];

}

var tmp = new Int16Array(16);
var shortpitch = 4;
var shortpitch2 = 8;
var shortpitch3 = 12;

// Rewritten for jsosc (JSOS): the same arithmetic, with the arrays only
// ever parameters or the module's scratch array (so they're indexed
// directly), the constants inline, and the four bytes stored one at a time
// instead of through a Uint32Array of the same buffer (recon_off is a
// multiple of 4, so it's the same bytes). The passes are functions of their
// own, each over arrays of one kind (Int16Array, then Uint8Arrays), which
// jsosc compiles a copy of per kind; mixed, they'd take the copy that asks
// every access what kind it is.
//
// A block with only a DC coefficient (most of them, in flat pictures) adds
// (dc + 4) >> 3 to every pixel, which is what the whole transform gives
// then (libvpx's vp8_dc_only_idct_add).
function vp8_short_idct4x4llm_c(recon, recon_off, predict, predict_off, stride, coeffs, coeffs_off) {
    if (ac_zero(coeffs, coeffs_off)) {
        dc_only_add(recon, recon_off, predict, predict_off, stride, (coeffs[coeffs_off] + 4) >> 3);
        return;
    }
    idct_columns(coeffs, coeffs_off);
    idct_rows_add(recon, recon_off, predict, predict_off, stride);
}

/** Whether coefficients 1 to 15 of the block at `off` are all 0. */
function ac_zero(coeffs, off) {
    let any = 0;
    for (let i = 1; i < 16; i++) any |= coeffs[off + i];
    return any === 0;
}

function dc_only_add(recon, recon_off, predict, predict_off, stride, dc) {
    for (let i = 0; i < 4; i++) {
        const p = predict_off + i * stride;
        const r = recon_off + i * stride;
        const r0 = clamp255(predict[p] + dc);
        const r1 = clamp255(predict[p + 1] + dc);
        const r2 = clamp255(predict[p + 2] + dc);
        const r3 = clamp255(predict[p + 3] + dc);
        recon[r] = r0;
        recon[r + 1] = r1;
        recon[r + 2] = r2;
        recon[r + 3] = r3;
    }
}

// 20091 is cos(pi/8) * sqrt(2) - 1, 35468 sin(pi/8) * sqrt(2), in Q16.
function idct_columns(coeffs, coeffs_off) {
    for (let i = 0; i < 4; i++) {
        const ip0 = coeffs[coeffs_off + i];
        const ip4 = coeffs[coeffs_off + 4 + i];
        const ip8 = coeffs[coeffs_off + 8 + i];
        const ip12 = coeffs[coeffs_off + 12 + i];
        const a1 = ip0 + ip8;
        const b1 = ip0 - ip8;
        const c1 = ((ip4 * 35468) >> 16) - (ip12 + ((ip12 * 20091) >> 16));
        const d1 = (ip4 + ((ip4 * 20091) >> 16)) + ((ip12 * 35468) >> 16);
        tmp[i] = a1 + d1;
        tmp[12 + i] = a1 - d1;
        tmp[4 + i] = b1 + c1;
        tmp[8 + i] = b1 - c1;
    }
}

function idct_rows_add(recon, recon_off, predict, predict_off, stride) {
    for (let i = 0; i < 4; i++) {
        const t0 = tmp[4 * i];
        const t1 = tmp[4 * i + 1];
        const t2 = tmp[4 * i + 2];
        const t3 = tmp[4 * i + 3];
        const a1 = t0 + t2;
        const b1 = t0 - t2;
        const c1 = ((t1 * 35468) >> 16) - (t3 + ((t3 * 20091) >> 16));
        const d1 = (t1 + ((t1 * 20091) >> 16)) + ((t3 * 35468) >> 16);
        const p = predict_off + i * stride;
        const r = recon_off + i * stride;
        const r0 = clamp255(predict[p] + ((a1 + d1 + 4) >> 3));
        const r1 = clamp255(predict[p + 1] + ((b1 + c1 + 4) >> 3));
        const r2 = clamp255(predict[p + 2] + ((b1 - c1 + 4) >> 3));
        const r3 = clamp255(predict[p + 3] + ((a1 - d1 + 4) >> 3));
        recon[r] = r0;
        recon[r + 1] = r1;
        recon[r + 2] = r2;
        recon[r + 3] = r3;
    }
}

function clamp255(x) {
    return x < 0 ? 0 : x > 255 ? 255 : x;
}
export { vp8_short_inv_walsh4x4_c, vp8_short_idct4x4llm_c };
