//! With the `occt` feature, build Open CASCADE from the vendored sources and the C++ bridge.
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=occt");
    #[cfg(feature = "occt")]
    occt::build();
}

#[cfg(feature = "occt")]
mod occt {
    pub fn build() {
        let root = occt_sys::occt_path();
        if !root.join("include").join("Standard_Version.hxx").is_file() {
            // OCCT 7.8.1 declares a CMake minimum below 3.5, which CMake 4 refuses unless told
            // which policy level to assume; older CMake ignores this variable.
            if std::env::var_os("CMAKE_POLICY_VERSION_MINIMUM").is_none() {
                std::env::set_var("CMAKE_POLICY_VERSION_MINIMUM", "3.5");
            }
            occt_sys::build_occt();
        }
        let include = root.join("include");
        let lib = root.join("lib");
        cc::Build::new()
            .cpp(true)
            .std("c++17")
            .include(&include)
            .file("occt/bridge.cpp")
            .file("occt/shapes.cpp")
            .warnings(false)
            .compile("ojc_occt_bridge");
        println!("cargo:rustc-link-search=native={}", lib.display());
        // Toolkits from the highest level down, as a static link resolves them.
        for name in [
            "TKDESTEP", "TKDEIGES", "TKDE", "TKXSBase", "TKOffset", "TKFillet", "TKBool", "TKBO", "TKFeat",
            "TKMesh", "TKHLR", "TKShHealing", "TKPrim", "TKTopAlgo", "TKGeomAlgo", "TKBRep", "TKGeomBase",
            "TKG3d", "TKG2d", "TKMath", "TKernel",
        ] {
            println!("cargo:rustc-link-lib=static={name}");
        }
        let target = std::env::var("CARGO_CFG_TARGET_OS").unwrap();
        match target.as_str() {
            "windows" => {
                for name in ["user32", "advapi32", "gdi32", "ws2_32", "shell32"] {
                    println!("cargo:rustc-link-lib={name}");
                }
            }
            "macos" => println!("cargo:rustc-link-lib=c++"),
            _ => {
                println!("cargo:rustc-link-lib=stdc++");
                println!("cargo:rustc-link-lib=pthread");
                println!("cargo:rustc-link-lib=dl");
            }
        }
    }
}
