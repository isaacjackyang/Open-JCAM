//! Compiles the machining recipe library to the instruction tree the engine embeds, and with the
//! `occt` feature builds Open CASCADE from the vendored sources and the C++ bridge.
#[path = "build/recipes.rs"]
mod recipes;

/// The recipe files in link order: a later definition of a name replaces an earlier one.
const RECIPES: [&str; 12] = [
    "recipes", "flow_recipes", "holder", "fixtures", "rotary_fixtures", "fixture_recovery", "regions", "links",
    "replay_geometry", "native_rest", "cutting_data", "stock_transfer",
];

fn compile_recipes() {
    let files: Vec<(String, String)> = RECIPES
        .iter()
        .map(|name| {
            let path = format!("recipes/{name}.recipe");
            println!("cargo:rerun-if-changed={path}");
            let src = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}"));
            (path, src)
        })
        .collect();
    let program = recipes::compile(&files).unwrap_or_else(|e| panic!("recipe library: {e}"));
    let out = std::path::Path::new(&std::env::var("OUT_DIR").unwrap()).join("recipes.json");
    std::fs::write(out, program).unwrap();
}

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=build/recipes.rs");
    println!("cargo:rerun-if-changed=occt");
    compile_recipes();
    #[cfg(feature = "occt")]
    occt::build();
}

#[cfg(feature = "occt")]
mod occt {
    pub fn build() {
        // Cargo's internal build directory layout can change. A restored CI
        // installation has a stable path independent of occt-sys's OUT_DIR.
        println!("cargo:rerun-if-env-changed=OPEN_JCAM_OCCT_DIR");
        let restored = std::env::var_os("OPEN_JCAM_OCCT_DIR").filter(|v| !v.is_empty());
        let root = restored.as_ref().map(std::path::PathBuf::from).unwrap_or_else(occt_sys::occt_path);
        if !root.join("include").join("Standard_Version.hxx").is_file() {
            assert!(restored.is_none(), "missing Open CASCADE headers under {}", root.display());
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
            // MSVC links the installed toolkits directly. Bundling the same
            // archives into every rlib adds hundreds of MB per incremental build.
            if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
                println!("cargo:rustc-link-lib=static:-bundle={name}");
            } else {
                println!("cargo:rustc-link-lib=static={name}");
            }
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
