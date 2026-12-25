import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	allRefused,
	CHILD_IMPORT,
	importsCopy,
	type Library,
	moduleRefusals,
} from "./module-check.ts";
import type { TempRepo } from "./temp-repo.ts";

// The variables a process.env write or a child's env may not set: each that names a program, a
// config, a startup file, a library path or a folder one of these is taken from, and each key that
// is no plain name.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const refused = (files: Readonly<Record<string, string>>, library?: Library): Promise<string[]> =>
	moduleRefusals(repos, files, library);

// Each variable in a process.env write, in a test, and in a child's env, in a source module.
function written(names: readonly string[]): Record<string, string> {
	const files: Record<string, string> = {};
	for (const [k, name] of names.entries()) {
		const n = String(k).padStart(2, "0");
		files[`p/test/w${n}.test.ts`] = `process.env.${name} = "./gen/x";\n`;
		files[`p/src/c${n}.ts`] =
			`${CHILD_IMPORT}spawnSync("git", ["status"], { env: { ...process.env, ${name}: "./gen/x" } });\n`;
	}
	return files;
}

// The lines of the variable list that name a program, a config, a startup file, a library path or
// a folder one of these is taken from, for the programs a module may start and those they start,
// each with variables it takes in.
const LINES: readonly (readonly [string, readonly string[]])[] = [
	[
		'"^(?:openssl_conf|openssl_modules|openssl_engines)$",',
		["OPENSSL_CONF", "OPENSSL_MODULES", "OPENSSL_ENGINES", "openssl_conf"],
	],
	[
		'"^(?:rustup_|dotnet_|coreclr_|cor_|complus_|collect_)",',
		[
			...["RUSTUP_TOOLCHAIN", "RUSTUP_HOME", "DOTNET_STARTUP_HOOKS", "DOTNET_ROOT"],
			...["CORECLR_ENABLE_PROFILING", "CORECLR_PROFILER_PATH", "COR_ENABLE_PROFILING"],
			...["COR_PROFILER_PATH", "COMPlus_ReadyToRun", "COLLECT_GCC"],
		],
	],
	[
		'"^(?:host_|target_)?(?:cmake|pkg_config)",',
		[
			...["CMAKE", "CMAKE_TOOLCHAIN_FILE", "CMAKE_C_COMPILER_LAUNCHER", "CMAKE_PREFIX_PATH"],
			...["HOST_CMAKE_TOOLCHAIN_FILE", "TARGET_CMAKE", "PKG_CONFIG", "PKG_CONFIG_PATH"],
			...["PKG_CONFIG_LIBDIR", "PKG_CONFIG_SYSROOT_DIR", "PKG_CONFIG_PATH_x86_64_pc_windows_msvc"],
			"TARGET_PKG_CONFIG_PATH",
		],
	],
	[
		'"^(?:host_|target_)?(?:cc|cxx|ar|ranlib|cxxstdlib|(?:c|cxx|cpp|ld|ar|ranlib)flags)(?:_\\\\w+)?$",',
		[
			...["CC", "CXX", "AR", "RANLIB", "CXXSTDLIB", "CFLAGS", "CXXFLAGS", "CPPFLAGS", "LDFLAGS"],
			...["ARFLAGS", "RANLIBFLAGS", "HOST_CC", "TARGET_CXX", "TARGET_AR", "HOST_CFLAGS"],
			...["CC_x86_64_pc_windows_msvc", "CFLAGS_x86_64_pc_windows_msvc", "CC_KNOWN_WRAPPER_CUSTOM"],
		],
	],
	[
		'"^(?:asm\\\\w*|cudacxx|cudahostcxx|cudaflags|fc|fflags|hipcxx|hipflags|ispc|ispcflags)$",',
		[
			...["ASM", "ASM_NASM", "ASMFLAGS", "CUDACXX", "CUDAHOSTCXX", "CUDAFLAGS", "FC", "FFLAGS"],
			...["HIPCXX", "HIPFLAGS", "ISPC", "ISPCFLAGS"],
		],
	],
	[
		'"^(?:objc|objcflags|objcxx|objcxxflags|rc|rcflags|swiftc|csflags)$",',
		["OBJC", "OBJCFLAGS", "OBJCXX", "OBJCXXFLAGS", "RC", "RCFLAGS", "SWIFTC", "CSFLAGS"],
	],
	[
		'"^(?:link|_link_|lib|libpath|cl|_cl_|include|vcinstalldir|vsinstalldir|programfiles)$",',
		[
			...["LINK", "_LINK_", "LIB", "LIBPATH", "CL", "_CL_", "INCLUDE", "VCINSTALLDIR"],
			...["VSINSTALLDIR", "ProgramFiles"],
		],
	],
	[
		'"^(?:gcc_exec_prefix|gcc_compare_debug|compiler_path|library_path|cpath)$",',
		["GCC_EXEC_PREFIX", "GCC_COMPARE_DEBUG", "COMPILER_PATH", "LIBRARY_PATH", "CPATH"],
	],
	[
		'"^(?:c|cplus|objc)_include_path$",',
		["C_INCLUDE_PATH", "CPLUS_INCLUDE_PATH", "OBJC_INCLUDE_PATH"],
	],
	[
		'"^(?:openssl_conf_include|localappdata|appdata|pnpm_home|corepack_home|npm_execpath)$",',
		[
			...["OPENSSL_CONF_INCLUDE", "LOCALAPPDATA", "LocalAppData", "APPDATA", "PNPM_HOME"],
			...["COREPACK_HOME", "npm_execpath"],
		],
	],
	[
		'"^(?:xdg_data_home|xdg_cache_home|zdotdir|gconv_path|psmodulepath|gnupghome)$",',
		["XDG_DATA_HOME", "XDG_CACHE_HOME", "ZDOTDIR", "GCONV_PATH", "PSModulePath", "GNUPGHOME"],
	],
	[
		'"^python(?:userbase|pycacheprefix|platlibdir|breakpoint|warnings|executable)$",',
		[
			...["PYTHONUSERBASE", "PYTHONPYCACHEPREFIX", "PYTHONPLATLIBDIR", "PYTHONBREAKPOINT"],
			...["PYTHONWARNINGS", "PYTHONEXECUTABLE"],
		],
	],
	[
		'"^(?:java_tool_options|jdk_java_options|_java_options|java_home|java_opts|classpath)$",',
		[
			"JAVA_TOOL_OPTIONS",
			"JDK_JAVA_OPTIONS",
			"_JAVA_OPTIONS",
			"JAVA_HOME",
			"JAVA_OPTS",
			"CLASSPATH",
		],
	],
	[
		'"^(?:gradle_opts|gradle_user_home|android_home|android_sdk_root|android_ndk_(?:home|root))$",',
		[
			...["GRADLE_OPTS", "GRADLE_USER_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT"],
			...["ANDROID_NDK_HOME", "ANDROID_NDK_ROOT"],
		],
	],
	[
		'"^(?:cargo|cargo_target_dir|cargo_build_target_dir|cargo_build_build_dir|rustc_linker)$",',
		[
			"CARGO",
			"CARGO_TARGET_DIR",
			"CARGO_BUILD_TARGET_DIR",
			"CARGO_BUILD_BUILD_DIR",
			"RUSTC_LINKER",
		],
	],
	[
		'"^(?:git_allow_protocol|makeflags|mflags|gnumakeflags|makefiles)$",',
		["GIT_ALLOW_PROTOCOL", "MAKEFLAGS", "MFLAGS", "GNUMAKEFLAGS", "MAKEFILES"],
	],
	[
		'"^(?:host_|target_)?nvcc(?:_\\\\w+)?$",',
		[
			...["NVCC", "NVCC_CCBIN", "NVCC_PREPEND_FLAGS", "NVCC_APPEND_FLAGS", "HOST_NVCC"],
			...["TARGET_NVCC", "NVCC_x86_64_unknown_linux_gnu"],
		],
	],
	[
		'"^(?:cross_compile|wasi_sdk_path|wasi_sysroot|wasm_musl_sysroot|pauthtest_\\\\w+)$",',
		[
			...["CROSS_COMPILE", "WASI_SDK_PATH", "WASI_SYSROOT", "WASM_MUSL_SYSROOT"],
			...["PAUTHTEST_SYSROOT", "PAUTHTEST_RESOURCE_DIR"],
		],
	],
	[
		'"^(?:sdkroot|developer_dir|objcplus_include_path|external_include|ccc_override_options)$",',
		[
			...["SDKROOT", "DEVELOPER_DIR", "OBJCPLUS_INCLUDE_PATH", "EXTERNAL_INCLUDE"],
			"CCC_OVERRIDE_OPTIONS",
		],
	],
	[
		'"^(?:zig_lib_dir|zig_libc|emcc_cflags|emcc_local_ports|em_config|em_cache|em_ports)$",',
		[
			...["ZIG_LIB_DIR", "ZIG_LIBC", "EMCC_CFLAGS", "EMCC_LOCAL_PORTS", "EM_CONFIG", "EM_CACHE"],
			"EM_PORTS",
		],
	],
	[
		'"^(?:em_llvm_root|em_compiler_wrapper|windowssdkdir|windowssdkversion|vctools\\\\w+)$",',
		[
			...["EM_LLVM_ROOT", "EM_COMPILER_WRAPPER", "WindowsSdkDir", "WindowsSDKVersion"],
			...["VCToolsVersion", "VCToolsInstallDir"],
		],
	],
	[
		'"^cargo_(?:target_\\\\w+|host)_rustdocflags$",',
		["CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTDOCFLAGS", "CARGO_HOST_RUSTDOCFLAGS"],
	],
	[
		'"^(?:cargo_alias_\\\\w+|cargo_credential_alias_\\\\w+|cargo_doc_browser|browser)$",',
		["CARGO_ALIAS_ZZ", "CARGO_CREDENTIAL_ALIAS_MY_PROVIDER", "CARGO_DOC_BROWSER", "BROWSER"],
	],
	[
		'"^(?:prefix|destdir|shell|makeshell|fpath|bash_loadables_path|inputrc)$",',
		["PREFIX", "DESTDIR", "SHELL", "MAKESHELL", "FPATH", "BASH_LOADABLES_PATH", "INPUTRC"],
	],
	[
		'"^(?:git_test_fsmonitor|less|lessopen|lessclose|lesskey\\\\w*)$",',
		[
			...["GIT_TEST_FSMONITOR", "LESS", "LESSOPEN", "LESSCLOSE", "LESSKEY", "LESSKEYIN"],
			"LESSKEY_CONTENT",
		],
	],
];

// The variables the list's other lines name, and one or more for each prefix there.
const OTHER_LINES: readonly string[] = [
	...["NODE_OPTIONS", "npm_config_node_options", "pnpm_config_node_options", "LD_PRELOAD"],
	...["DYLD_INSERT_LIBRARIES", "PATH", "PATHEXT", "NODE", "npm_node_execpath"],
	...["NoDefaultCurrentDirectoryInExePath", "ComSpec", "GIT_CONFIG", "GIT_CONFIG_COUNT"],
	...["GIT_CONFIG_GLOBAL", "HOME", "HOMEDRIVE", "HOMEPATH", "USERPROFILE", "XDG_CONFIG_HOME"],
	...["GIT_DIR", "GIT_COMMON_DIR", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS", "GIT_EDITOR"],
	...["GIT_SEQUENCE_EDITOR", "GIT_PAGER", "GIT_EXTERNAL_DIFF", "GIT_PROXY_COMMAND"],
	...["GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "SSH_ASKPASS", "EDITOR", "VISUAL", "PAGER"],
	...["CARGO_HOME", "RUSTC", "RUSTDOC", "RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER"],
	...["RUSTFLAGS", "RUSTDOCFLAGS", "CARGO_BUILD_RUSTC", "CARGO_BUILD_RUSTDOC"],
	...["CARGO_BUILD_RUSTC_WRAPPER", "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER"],
	...["CARGO_BUILD_RUSTFLAGS", "CARGO_BUILD_RUSTDOCFLAGS", "CARGO_ENCODED_RUSTFLAGS"],
	...["CARGO_ENCODED_RUSTDOCFLAGS", "CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUNNER"],
	...["CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER", "CARGO_HOST_RUNNER", "CARGO_HOST_LINKER"],
	...["CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS", "CARGO_HOST_RUSTFLAGS"],
	...["CARGO_REGISTRY_CREDENTIAL_PROVIDER", "CARGO_REGISTRIES_LOCAL_CREDENTIAL_PROVIDER"],
	...["CARGO_REGISTRY_GLOBAL_CREDENTIAL_PROVIDERS", "BASH_ENV", "ENV", "SHELLOPTS"],
	...["BASHOPTS", "PS4", "PROMPT_COMMAND", "PERLOPT", "PERL5OPT", "PERLLIB", "PERL5LIB"],
	...["PERL5DB", "RUBYOPT", "RUBYLIB", "PYTHONSTARTUP", "PYTHONPATH", "PYTHONHOME"],
	"PYTHONINSPECT",
];

describe("the variables a process.env write or a child's env may not set", () => {
	it("refuses each variable of the list in a process.env write and in a child's env", async () => {
		const files = written(LINES.flatMap(([, names]) => names));
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("refuses the system loader's run path, which its prefix already takes in", async () => {
		const files = written(["LD_RUN_PATH"]);
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("refuses rustup's and pnpm's folders and a key that is no plain name, in a write and in a child's env, and passes a plain one", async () => {
		const write = (lhs: string, value: string): string =>
			`${CHILD_IMPORT}export function f() {\n\t${lhs} = ${value};\n\treturn spawnSync("ps", ["test"]);\n}\n`;
		const child = (key: string, value: string): string =>
			`${CHILD_IMPORT}export function f() {\n\treturn spawnSync("ps", ["run", "x"], { env: { ...process.env, ${key}: ${value} } });\n}\n`;
		const assign = `${CHILD_IMPORT}export function f() {\n\tObject.assign(process.env, { "BASH_FUNC_git%%": "() { echo x; }" });\n\treturn spawnSync("ps", ["test"]);\n}\n`;
		const files = {
			"p/src/a.ts": write("process.env.RUSTUP_TOOLCHAIN", '"D:/t"'),
			"p/src/b.ts": write("process.env.RUSTUP_HOME", '"D:/r"'),
			"p/src/c.ts": write("process.env.LOCALAPPDATA", '"D:/l"'),
			"p/src/d.ts": write('process.env["BASH_FUNC_git%%"]', '"() { echo x; }"'),
			"p/src/e.ts": assign,
			"p/src/f.ts": child("RUSTUP_TOOLCHAIN", '"D:/t"'),
			"p/src/g.ts": child("RUSTUP_HOME", '"D:/r"'),
			"p/src/h.ts": child("LOCALAPPDATA", '"D:/l"'),
			"p/src/i.ts": child('"BASH_FUNC_git%%"', '"() { echo x; }"'),
			"p/src/j.ts": write("process.env.CARGO_HOME", '"D:/c"'),
			"p/src/k.ts": child("CARGO_HOME", '"D:/c"'),
			"p/src/l.ts": write('process.env["CC_x86_64-pc-windows-msvc"]', '"./gen/cc"'),
			"p/src/m.ts": child('"CC_x86_64-pc-windows-msvc"', '"./gen/cc"'),
			"p/src/n.ts": write('process.env["ProgramFiles(x86)"]', '"./gen"'),
			"p/src/o.ts": `${CHILD_IMPORT}Object.assign(process.env, { CI: "1", "A-B": "2" });\n`,
			"p/test/p.test.ts": 'const key = "PKG_CONFIG_PATH";\nprocess.env[key] = "./gen";\n',
		};
		expect(await refused(files)).toEqual(allRefused(files));
		const plain = {
			"q/src/a.ts": write("process.env.FOO", '"1"'),
			"q/src/b.ts": child("FOO", '"1"'),
			"q/src/c.ts": `${CHILD_IMPORT}Object.assign(process.env, { CI: "1", "A_B": "2" });\n`,
		};
		expect(await refused(plain)).toEqual([]);
	});

	it("passes the variables that name no program, config, startup file, library path or folder one is taken from", async () => {
		const names = [
			...["CI", "TZ", "VITEST_POOL", "SSL_CERT_FILE", "SSL_CERT_DIR", "MY_OPENSSL_FLAG"],
			...["OPENSSL_CONF_EXTRA", "FOO", "CARGO_TERM_COLOR", "CARGO_INCREMENTAL", "XDG_STATE_HOME"],
			...["GIT_TERMINAL_PROMPT", "GIT_WORK_TREE", "CORS_ORIGIN", "COREPACK_ENABLE_STRICT"],
			...["RUSTUP", "TARGET", "HOST_NAME", "CCACHE_DIR_X", "LINKER_NAME", "PYTHONUTF8"],
			...["SOURCE_DATE_EPOCH", "CLANG_NO_DEFAULT_CONFIG", "VSCMD_VER", "VSCMD_ARG_TGT_ARCH"],
			...["VisualStudioVersion", "TOOLCHAINS", "MACOSX_DEPLOYMENT_TARGET", "SYSROOT"],
			...["CARGO_BUILD_JOBS", "CARGO_SOURCE_CRATES_IO_REPLACE_WITH", "LESSSECURE", "GIT_TRACE"],
		];
		expect(await refused(written(names))).toEqual([]);
	});

	it("refuses OpenSSL's config written in a global setup, a setup file and a test, and its module and engine folders in a global setup", async () => {
		const config =
			'export default { test: { globalSetup: "./test/setup.ts", setupFiles: ["./test/each.ts"] } };\n';
		const setup = (lines: string): string => `export default function setup() {\n${lines}}\n`;
		const files = {
			"p/vitest.config.ts": config,
			"p/test/setup.ts": setup('\tprocess.env.OPENSSL_CONF = "./gen/x.cnf";\n'),
			"p/test/each.ts": 'process.env.OPENSSL_CONF = "./gen/x.cnf";\n',
			"p/test/a.test.ts": 'process.env.OPENSSL_CONF = "./gen/x.cnf";\n',
			"q/vitest.config.ts": config,
			"q/test/setup.ts": setup(
				'\tprocess.env.OPENSSL_MODULES = "./gen";\n\tprocess.env.OPENSSL_ENGINES = "./gen";\n',
			),
			"q/test/each.ts": "export {};\n",
		};
		expect(await refused(files)).toEqual(
			[
				"p/test/setup.ts: unsupported",
				"p/test/each.ts: unsupported",
				"p/test/a.test.ts: unsupported",
				"q/test/setup.ts: unsupported",
			].sort(),
		);
	});
});

// Each rule: its text in lib/imports.ts and what replaces it in a copy, and files the real check
// refuses that the copy passes.
const RULES: readonly (readonly [string, string, string, Readonly<Record<string, string>>])[] = [
	...LINES.map(([line, names]) => [`the list's line ${line}`, line, "", written(names)] as const),
	[
		"a process.env member written by a key that is no plain name",
		"if (!PLAIN_VARIABLE.test(value) || LOADING_VARIABLES.test(value)) report(value, read.at);",
		"if (LOADING_VARIABLES.test(value)) report(value, read.at);",
		{
			"p/src/a.ts": 'process.env["BASH_FUNC_git%%"] = "() { echo x; }";\n',
			"p/src/b.ts": 'process.env["CC_x86_64-pc-windows-msvc"] = "./gen/cc";\n',
		},
	],
	[
		"a delete of each variable of the list, which takes its value away",
		"if (!memberWritten(tokens, last) && !deleted(tokens, last)) continue;",
		"if (!memberWritten(tokens, last)) continue;",
		Object.fromEntries(
			[...OTHER_LINES, ...LINES.flatMap(([, names]) => names)].map((name, k) => [
				`p/test/d${String(k).padStart(3, "0")}.test.ts`,
				`delete process.env.${name};\n`,
			]),
		),
	],
	[
		"Object.assign into process.env of a key that is no plain name",
		"\t\t\t\tif (name !== null && !PLAIN_VARIABLE.test(name)) return false;\n",
		"",
		{ "p/src/a.ts": 'Object.assign(process.env, { "BASH_FUNC_git%%": "() { echo x; }" });\n' },
	],
];

describe("mutations: each rule taken out lets the rows it refuses through", () => {
	it.each(RULES)(
		"%s",
		async (_rule, from, to, files) => {
			expect(await refused(files)).toEqual(allRefused(files));
			expect(await refused(files, importsCopy(copies, from, to))).toEqual([]);
		},
		60_000,
	);
});
