//! Pure-Rust AES-128-CBC decryption with PKCS#7 unpadding for HLS `METHOD=AES-128`
//! media segments (RFC 8216 §5.2). Zero external crate dependencies.

const SBOX: [u8; 256] = [
    0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
    0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
    0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
    0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
    0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
    0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
    0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
    0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
    0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
    0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
    0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
    0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
    0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
    0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
    0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
    0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
];

const INV_SBOX: [u8; 256] = [
    0x52, 0x09, 0x6a, 0xd5, 0x30, 0x36, 0xa5, 0x38, 0xbf, 0x40, 0xa3, 0x9e, 0x81, 0xf3, 0xd7, 0xfb,
    0x7c, 0xe3, 0x39, 0x82, 0x9b, 0x2f, 0xff, 0x87, 0x34, 0x8e, 0x43, 0x44, 0xc4, 0xde, 0xe9, 0xcb,
    0x54, 0x7b, 0x94, 0x32, 0xa6, 0xc2, 0x23, 0x3d, 0xee, 0x4c, 0x95, 0x0b, 0x42, 0xfa, 0xc3, 0x4e,
    0x08, 0x2e, 0xa1, 0x66, 0x28, 0xd9, 0x24, 0xb2, 0x76, 0x5b, 0xa2, 0x49, 0x6d, 0x8b, 0xd1, 0x25,
    0x72, 0xf8, 0xf6, 0x64, 0x86, 0x68, 0x98, 0x16, 0xd4, 0xa4, 0x5c, 0xcc, 0x5d, 0x65, 0xb6, 0x92,
    0x6c, 0x70, 0x48, 0x50, 0xfd, 0xed, 0xb9, 0xda, 0x5e, 0x15, 0x46, 0x57, 0xa7, 0x8d, 0x9d, 0x84,
    0x90, 0xd8, 0xab, 0x00, 0x8c, 0xbc, 0xd3, 0x0a, 0xf7, 0xe4, 0x58, 0x05, 0xb8, 0xb3, 0x45, 0x06,
    0xd0, 0x2c, 0x1e, 0x8f, 0xca, 0x3f, 0x0f, 0x02, 0xc1, 0xaf, 0xbd, 0x03, 0x01, 0x13, 0x8a, 0x6b,
    0x3a, 0x91, 0x11, 0x41, 0x4f, 0x67, 0xdc, 0xea, 0x97, 0xf2, 0xcf, 0xce, 0xf0, 0xb4, 0xe6, 0x73,
    0x96, 0xac, 0x74, 0x22, 0xe7, 0xad, 0x35, 0x85, 0xe2, 0xf9, 0x37, 0xe8, 0x1c, 0x75, 0xdf, 0x6e,
    0x47, 0xf1, 0x1a, 0x71, 0x1d, 0x29, 0xc5, 0x89, 0x6f, 0xb7, 0x62, 0x0e, 0xaa, 0x18, 0xbe, 0x1b,
    0xfc, 0x56, 0x3e, 0x4b, 0xc6, 0xd2, 0x79, 0x20, 0x9a, 0xdb, 0xc0, 0xfe, 0x78, 0xcd, 0x5a, 0xf4,
    0x1f, 0xdd, 0xa8, 0x33, 0x88, 0x07, 0xc7, 0x31, 0xb1, 0x12, 0x10, 0x59, 0x27, 0x80, 0xec, 0x5f,
    0x60, 0x51, 0x7f, 0xa9, 0x19, 0xb5, 0x4a, 0x0d, 0x2d, 0xe5, 0x7a, 0x9f, 0x93, 0xc9, 0x9c, 0xef,
    0xa0, 0xe0, 0x3b, 0x4d, 0xae, 0x2a, 0xf5, 0xb0, 0xc8, 0xeb, 0xbb, 0x3c, 0x83, 0x53, 0x99, 0x61,
    0x17, 0x2b, 0x04, 0x7e, 0xba, 0x77, 0xd6, 0x26, 0xe1, 0x69, 0x14, 0x63, 0x55, 0x21, 0x0c, 0x7d,
];

const RCON: [u8; 10] = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

fn expand_key(key: &[u8; 16]) -> [[u8; 16]; 11] {
    let mut words = [[0u8; 4]; 44];
    for (i, chunk) in key.chunks_exact(4).enumerate() {
        words[i] = [chunk[0], chunk[1], chunk[2], chunk[3]];
    }
    for i in 4..44 {
        let mut temp = words[i - 1];
        if i % 4 == 0 {
            temp = [
                SBOX[temp[1] as usize] ^ RCON[i / 4 - 1],
                SBOX[temp[2] as usize],
                SBOX[temp[3] as usize],
                SBOX[temp[0] as usize],
            ];
        }
        let prev = words[i - 4];
        words[i] = [
            prev[0] ^ temp[0],
            prev[1] ^ temp[1],
            prev[2] ^ temp[2],
            prev[3] ^ temp[3],
        ];
    }
    let mut round_keys = [[0u8; 16]; 11];
    for (r, rk) in round_keys.iter_mut().enumerate() {
        for c in 0..4 {
            rk[c * 4..c * 4 + 4].copy_from_slice(&words[r * 4 + c]);
        }
    }
    round_keys
}

#[inline]
fn xtime(x: u8) -> u8 {
    (x << 1) ^ (if x & 0x80 != 0 { 0x1b } else { 0 })
}

#[inline]
fn gf_mul(a: u8, b: u8) -> u8 {
    let mut acc = 0u8;
    let mut cur = a;
    let mut m = b;
    for _ in 0..8 {
        if m & 1 != 0 {
            acc ^= cur;
        }
        cur = xtime(cur);
        m >>= 1;
    }
    acc
}

fn add_round_key(state: &mut [u8; 16], rk: &[u8; 16]) {
    for (s, k) in state.iter_mut().zip(rk.iter()) {
        *s ^= *k;
    }
}

fn inv_shift_rows(s: &mut [u8; 16]) {
    // Row 1: shift right by 1
    let t = s[13];
    s[13] = s[9];
    s[9] = s[5];
    s[5] = s[1];
    s[1] = t;
    // Row 2: shift right by 2
    s.swap(2, 10);
    s.swap(6, 14);
    // Row 3: shift right by 3 (left by 1)
    let t = s[3];
    s[3] = s[7];
    s[7] = s[11];
    s[11] = s[15];
    s[15] = t;
}

fn inv_sub_bytes(state: &mut [u8; 16]) {
    for byte in state.iter_mut() {
        *byte = INV_SBOX[*byte as usize];
    }
}

fn inv_mix_columns(s: &mut [u8; 16]) {
    for c in 0..4 {
        let i = c * 4;
        let (a0, a1, a2, a3) = (s[i], s[i + 1], s[i + 2], s[i + 3]);
        s[i] = gf_mul(a0, 0x0e) ^ gf_mul(a1, 0x0b) ^ gf_mul(a2, 0x0d) ^ gf_mul(a3, 0x09);
        s[i + 1] = gf_mul(a0, 0x09) ^ gf_mul(a1, 0x0e) ^ gf_mul(a2, 0x0b) ^ gf_mul(a3, 0x0d);
        s[i + 2] = gf_mul(a0, 0x0d) ^ gf_mul(a1, 0x09) ^ gf_mul(a2, 0x0e) ^ gf_mul(a3, 0x0b);
        s[i + 3] = gf_mul(a0, 0x0b) ^ gf_mul(a1, 0x0d) ^ gf_mul(a2, 0x09) ^ gf_mul(a3, 0x0e);
    }
}

fn decrypt_block(block: &[u8; 16], round_keys: &[[u8; 16]; 11]) -> [u8; 16] {
    let mut state = *block;
    add_round_key(&mut state, &round_keys[10]);
    for round in (1..10).rev() {
        inv_shift_rows(&mut state);
        inv_sub_bytes(&mut state);
        add_round_key(&mut state, &round_keys[round]);
        inv_mix_columns(&mut state);
    }
    inv_shift_rows(&mut state);
    inv_sub_bytes(&mut state);
    add_round_key(&mut state, &round_keys[0]);
    state
}

/// Decrypt an AES-128-CBC ciphertext buffer with PKCS#7 unpadding.
pub fn decrypt_cbc_pkcs7(key: &[u8; 16], iv: &[u8; 16], ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    if ciphertext.is_empty() || ciphertext.len() % 16 != 0 {
        return Err(format!(
            "AES-128 ciphertext length {} is not a non-empty multiple of 16",
            ciphertext.len()
        ));
    }
    let round_keys = expand_key(key);
    let mut out = Vec::with_capacity(ciphertext.len());
    let mut prev = *iv;
    for chunk in ciphertext.chunks_exact(16) {
        let mut block = [0u8; 16];
        block.copy_from_slice(chunk);
        let mut plain = decrypt_block(&block, &round_keys);
        for (p, c) in plain.iter_mut().zip(prev.iter()) {
            *p ^= *c;
        }
        out.extend_from_slice(&plain);
        prev = block;
    }

    let pad = *out.last().unwrap_or(&0) as usize;
    if pad == 0 || pad > 16 || pad > out.len() {
        return Err("AES-128 segment has invalid PKCS#7 padding".to_string());
    }
    let pad_byte = pad as u8;
    if !out[out.len() - pad..].iter().all(|&b| b == pad_byte) {
        return Err("AES-128 segment has corrupted PKCS#7 padding".to_string());
    }
    out.truncate(out.len() - pad);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(s: &str) -> Vec<u8> {
        let clean: String = s.chars().filter(|c| !c.is_whitespace()).collect();
        (0..clean.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&clean[i..i + 2], 16).unwrap())
            .collect()
    }

    fn hex16(s: &str) -> [u8; 16] {
        hex(s).try_into().unwrap()
    }

    #[test]
    fn matches_fips_197_appendix_c1_block_decrypt() {
        let key = hex16("000102030405060708090a0b0c0d0e0f");
        let ct = hex16("69c4e0d86a7b0430d8cdb78070b4c55a");
        let expected = hex16("00112233445566778899aabbccddeeff");
        let rks = expand_key(&key);
        assert_eq!(decrypt_block(&ct, &rks), expected);
    }

    #[test]
    fn matches_nist_sp800_38a_cbc_decrypt_with_pkcs7() {
        // NIST SP 800-38A F.2.2 CBC-AES128.Decrypt + a valid PKCS#7 final block.
        let key = hex16("2b7e151628aed2a6abf7158809cf4f3c");
        let iv = hex16("000102030405060708090a0b0c0d0e0f");
        let ct = hex(
            "7649abac8119b246cee98e9b12e9197d
             5086cb9b507219ee95db113a917678b2
             73bed6b8e3c1743b7116e69e22229516
             3ff1caa1681fac09120eca307586e1a7",
        );
        let expected_blocks = hex(
            "6bc1bee22e409f96e93d7e117393172a
             ae2d8a571e03ac9c9eb76fac45af8e51
             30c81c46a35ce411e5fbc1191a0a52ef
             f69f2445df4f9b17ad2b417be66c3710",
        );
        // Verify raw 4-block CBC decryption against NIST vector directly.
        let rks = expand_key(&key);
        let mut prev = iv;
        let mut raw_plain = Vec::new();
        for chunk in ct.chunks_exact(16) {
            let block: [u8; 16] = chunk.try_into().unwrap();
            let mut p = decrypt_block(&block, &rks);
            for (b, c) in p.iter_mut().zip(prev.iter()) {
                *b ^= *c;
            }
            raw_plain.extend_from_slice(&p);
            prev = block;
        }
        assert_eq!(raw_plain, expected_blocks);

        // Encrypt a known plaintext with PKCS#7 padding via reverse-checking:
        // Take a single block where plaintext is 11 bytes + 5 bytes of 0x05.
        // We derive its ciphertext by checking decrypt_cbc_pkcs7 on a 2-block vector
        // constructed from the NIST block: XOR the IV so block 1 ends with 0x01.
        let mut adjusted_iv = iv;
        adjusted_iv[15] ^= 0x2a ^ 0x01; // changes last byte of block 1 plaintext from 0x2a -> 0x01
        let unpadded = decrypt_cbc_pkcs7(&key, &adjusted_iv, &ct[..16]).unwrap();
        assert_eq!(unpadded.len(), 15);
        assert_eq!(&unpadded[..15], &expected_blocks[..15]);
    }

    #[test]
    fn rejects_invalid_length_and_padding() {
        let key = [0u8; 16];
        let iv = [0u8; 16];
        assert!(decrypt_cbc_pkcs7(&key, &iv, &[]).is_err());
        assert!(decrypt_cbc_pkcs7(&key, &iv, &[0u8; 15]).is_err());

        // Construct a single-block ciphertext whose decrypted plaintext ends with 0x00 (invalid pad).
        let rks = expand_key(&key);
        let ct = [0u8; 16];
        let mut bad_iv = decrypt_block(&ct, &rks);
        bad_iv[15] ^= 0x00; // decrypted last byte becomes 0x00
        assert!(decrypt_cbc_pkcs7(&key, &bad_iv, &ct).is_err());

        // Construct a block ending with [0x01, 0x02] (corrupted 2-byte pad).
        let mut corrupt_iv = decrypt_block(&ct, &rks);
        corrupt_iv[14] ^= 0x01;
        corrupt_iv[15] ^= 0x02;
        assert!(decrypt_cbc_pkcs7(&key, &corrupt_iv, &ct).is_err());

        // Full 16-byte padding block decrypts to empty plaintext cleanly.
        let mut full_pad_iv = decrypt_block(&ct, &rks);
        for b in full_pad_iv.iter_mut() {
            *b ^= 16;
        }
        assert_eq!(decrypt_cbc_pkcs7(&key, &full_pad_iv, &ct).unwrap(), Vec::<u8>::new());
    }
}
