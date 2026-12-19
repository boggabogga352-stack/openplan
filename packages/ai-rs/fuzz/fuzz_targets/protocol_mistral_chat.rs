#![no_main]

use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    openplan_ai::fuzz_support::fuzz_protocol_mistral_chat(data);
});
