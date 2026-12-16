import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  AlertCircle,
  Check,
  ChevronRight,
  Copy,
  Cpu,
  FileCode2,
  Languages,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  X,
} from "lucide-react";
import {
  disassemble_dex_class,
  list_dex_classes,
  replace_dex_strings,
  search_dex_strings,
} from "../api";
import type { DexClassSummary, DexStringHit, OpStats } from "../types";
import {
  formatApiError,
  formatBytes,
  formatOpStats,
  getPathBasename,
  pluralizeRu,
} from "../utils/format";

import "./DexExplorerTab.css";
export interface DexExplorerTabProps {
  apkPath: string;
  onRefreshPanes: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

type DexSubView = "classes" | "strings";

interface PackageGroup {
  packageName: string;
  displayName: string;
  classes: DexClassSummary[];
}

type SmaliTokenKind =
  | "plain"
  | "directive"
  | "opcode-primary"
  | "opcode-secondary"
  | "string"
  | "comment"
  | "keyword"
  | "label"
  | "register"
  | "number";

interface SmaliToken {
  kind: SmaliTokenKind;
  text: string;
}

const SMALI_DIRECTIVES = new Set([
  ".class",
  ".super",
  ".source",
  ".implements",
  ".field",
  ".method",
  ".end",
  ".registers",
  ".locals",
  ".param",
  ".prologue",
  ".epilogue",
  ".line",
  ".local",
  ".restart",
  ".annotation",
  ".subannotation",
  ".catch",
  ".catchall",
  ".packed-switch",
  ".sparse-switch",
  ".array-data",
  ".enum",
  ".value",
]);

const SMALI_END_TARGETS = new Set([
  "method",
  "field",
  "annotation",
  "subannotation",
  "param",
  "local",
  "packed-switch",
  "sparse-switch",
  "array-data",
]);

const SMALI_ACCESS_KEYWORDS = new Set([
  "public",
  "private",
  "protected",
  "static",
  "final",
  "synchronized",
  "declared-synchronized",
  "volatile",
  "bridge",
  "transient",
  "varargs",
  "native",
  "interface",
  "abstract",
  "strictfp",
  "synthetic",
  "annotation",
  "enum",
  "constructor",
  "system",
  "runtime",
  "build",
]);

const SMALI_PRIMARY_OPCODE_PREFIXES = [
  "const-string",
  "invoke-",
  "return",
  "if-",
  "goto",
  "throw",
  "new-instance",
  "packed-switch",
  "sparse-switch",
];

const SMALI_SECONDARY_OPCODE_PREFIXES = [
  "nop",
  "move",
  "const",
  "monitor-",
  "check-cast",
  "instance-of",
  "array-length",
  "new-array",
  "filled-new-array",
  "fill-array-data",
  "cmp",
  "aget",
  "aput",
  "iget",
  "iput",
  "sget",
  "sput",
  "neg-",
  "not-",
  "int-to-",
  "long-to-",
  "float-to-",
  "double-to-",
  "add-",
  "sub-",
  "rsub-",
  "mul-",
  "div-",
  "rem-",
  "and-",
  "or-",
  "xor-",
  "shl-",
  "shr-",
  "ushr-",
];

function classifySmaliOpcode(word: string): SmaliTokenKind | null {
  for (const prefix of SMALI_PRIMARY_OPCODE_PREFIXES) {
    if (word === prefix || word.startsWith(prefix)) {
      return "opcode-primary";
    }
  }
  for (const prefix of SMALI_SECONDARY_OPCODE_PREFIXES) {
    if (word === prefix || word.startsWith(prefix)) {
      return "opcode-secondary";
    }
  }
  return null;
}

function tokenizeSmaliLine(line: string): SmaliToken[] {
  if (!line) {
    return [{ kind: "plain", text: "" }];
  }

  const tokens: SmaliToken[] = [];
  const len = line.length;
  let i = 0;
  let seenFirstWord = false;
  let expectingEndTarget = false;
  let isDirectiveLine = false;

  const pushToken = (kind: SmaliTokenKind, text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) {
      prev.text += text;
    } else {
      tokens.push({ kind, text });
    }
  };

  while (i < len) {
    const ch = line[i];

    // Whitespace
    if (ch === " " || ch === "\t") {
      let end = i + 1;
      while (end < len && (line[end] === " " || line[end] === "\t")) {
        end += 1;
      }
      pushToken("plain", line.slice(i, end));
      i = end;
      continue;
    }

    // Comment
    if (ch === "#") {
      pushToken("comment", line.slice(i));
      break;
    }

    // String literal
    if (ch === '"') {
      let end = i + 1;
      while (end < len) {
        if (line[end] === "\\" && end + 1 < len) {
          end += 2;
          continue;
        }
        if (line[end] === '"') {
          end += 1;
          break;
        }
        end += 1;
      }
      pushToken("string", line.slice(i, end));
      seenFirstWord = true;
      expectingEndTarget = false;
      i = end;
      continue;
    }

    // Character literal
    if (ch === "'") {
      let end = i + 1;
      while (end < len) {
        if (line[end] === "\\" && end + 1 < len) {
          end += 2;
          continue;
        }
        if (line[end] === "'") {
          end += 1;
          break;
        }
        end += 1;
      }
      pushToken("string", line.slice(i, end));
      seenFirstWord = true;
      expectingEndTarget = false;
      i = end;
      continue;
    }

    // Label (:cond_0, :goto_1, :try_start_0)
    if (ch === ":" && (!seenFirstWord || i === 0 || /[\s,]/.test(line[i - 1]))) {
      let end = i + 1;
      while (end < len && /[A-Za-z0-9_$-]/.test(line[end])) {
        end += 1;
      }
      if (end > i + 1) {
        pushToken("label", line.slice(i, end));
        seenFirstWord = true;
        expectingEndTarget = false;
        i = end;
        continue;
      }
    }

    // Punctuation delimiters
    if (",{}()[]=".includes(ch)) {
      pushToken("plain", ch);
      i += 1;
      continue;
    }

    // Read word chunk until whitespace, quote, comment, or delimiter
    let end = i;
    while (end < len && !/[\s"'#,{}()[\]=]/.test(line[end])) {
      end += 1;
    }
    const word = line.slice(i, end);

    if (!seenFirstWord) {
      seenFirstWord = true;
      if (word.startsWith(".") && SMALI_DIRECTIVES.has(word)) {
        isDirectiveLine = true;
        expectingEndTarget = word === ".end" || word === ".restart";
        pushToken("directive", word);
      } else {
        const opcodeKind = classifySmaliOpcode(word);
        if (opcodeKind) {
          pushToken(opcodeKind, word);
        } else {
          pushToken("plain", word);
        }
      }
    } else if (expectingEndTarget && SMALI_END_TARGETS.has(word)) {
      expectingEndTarget = false;
      pushToken("directive", word);
    } else if (isDirectiveLine && SMALI_ACCESS_KEYWORDS.has(word)) {
      expectingEndTarget = false;
      pushToken("keyword", word);
    } else if (/^[vp]\d+$/.test(word)) {
      expectingEndTarget = false;
      pushToken("register", word);
    } else if (
      /^-?0x[0-9a-fA-F]+[lLsStT]?$/.test(word) ||
      /^-?\d+[lLfFdD]?$/.test(word)
    ) {
      expectingEndTarget = false;
      pushToken("number", word);
    } else {
      expectingEndTarget = false;
      pushToken("plain", word);
    }

    i = end;
  }

  return tokens;
}

function compareDexNames(a: string, b: string): number {
  const dexOrder = (name: string): number => {
    if (name === "classes.dex") return 1;
    const match = /^classes(\d+)\.dex$/i.exec(name);
    if (match) return Number.parseInt(match[1], 10);
    return Number.MAX_SAFE_INTEGER;
  };
  const oa = dexOrder(a);
  const ob = dexOrder(b);
  if (oa !== ob) return oa - ob;
  return a.localeCompare(b);
}

function classKey(
  cls: Pick<DexClassSummary, "dex_name" | "class_descriptor">,
): string {
  return `${cls.dex_name}::${cls.class_descriptor}`;
}

function stringHitKey(hit: DexStringHit): string {
  return `${hit.dex_name}#${hit.index}`;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function DexExplorerTab({
  apkPath,
  onRefreshPanes,
  onNotify,
}: DexExplorerTabProps) {
  const [subView, setSubView] = useState<DexSubView>("classes");

  // --- Classes & Smali state ---
  const [classQuery, setClassQuery] = useState("");
  const [debouncedClassQuery, setDebouncedClassQuery] = useState("");
  const [classes, setClasses] = useState<DexClassSummary[]>([]);
  const [knownDexFiles, setKnownDexFiles] = useState<string[]>([]);
  const [selectedDexFilter, setSelectedDexFilter] = useState<string>("ALL");
  const [classesLoading, setClassesLoading] = useState(false);
  const [classesError, setClassesError] = useState<string | null>(null);
  const [expandedPackages, setExpandedPackages] = useState<
    Record<string, boolean>
  >({});
  const [selectedClass, setSelectedClass] = useState<DexClassSummary | null>(
    null,
  );
  const [smaliCode, setSmaliCode] = useState<string | null>(null);
  const [smaliLoading, setSmaliLoading] = useState(false);
  const [smaliError, setSmaliError] = useState<string | null>(null);
  const [smaliFilter, setSmaliFilter] = useState("");
  const [copiedSmali, setCopiedSmali] = useState(false);

  // --- Strings & Patcher state ---
  const [stringQuery, setStringQuery] = useState("");
  const [useRegex, setUseRegex] = useState(false);
  const [stringHits, setStringHits] = useState<DexStringHit[]>([]);
  const [stringsLoading, setStringsLoading] = useState(false);
  const [stringsError, setStringsError] = useState<string | null>(null);
  const [hasSearchedStrings, setHasSearchedStrings] = useState(false);
  const [lastStringSearch, setLastStringSearch] = useState<{
    query: string;
    regex: boolean;
  } | null>(null);
  const [stringDexFilter, setStringDexFilter] = useState<string>("ALL");
  const [selectedStringKey, setSelectedStringKey] = useState<string | null>(
    null,
  );

  const [findText, setFindText] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [patchDexName, setPatchDexName] = useState<string>("");
  const [autoSign, setAutoSign] = useState(true);
  const [patching, setPatching] = useState(false);
  const [patchError, setPatchError] = useState<string | null>(null);
  const [lastPatchResult, setLastPatchResult] = useState<{
    stats: OpStats;
    autoSigned: boolean;
    dexTarget: string;
  } | null>(null);

  const classReqIdRef = useRef(0);
  const smaliReqIdRef = useRef(0);
  const stringReqIdRef = useRef(0);
  const replaceInputRef = useRef<HTMLTextAreaElement | null>(null);
  const smaliPaneRef = useRef<HTMLElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  // Reset state when apkPath changes
  useEffect(() => {
    setClassQuery("");
    setDebouncedClassQuery("");
    setClasses([]);
    setKnownDexFiles([]);
    setSelectedDexFilter("ALL");
    setClassesError(null);
    setExpandedPackages({});
    setSelectedClass(null);
    setSmaliCode(null);
    setSmaliError(null);
    setSmaliFilter("");
    setCopiedSmali(false);

    setStringQuery("");
    setUseRegex(false);
    setStringHits([]);
    setStringsError(null);
    setHasSearchedStrings(false);
    setLastStringSearch(null);
    setStringDexFilter("ALL");
    setSelectedStringKey(null);
    setFindText("");
    setReplaceText("");
    setPatchDexName("");
    setPatchError(null);
    setLastPatchResult(null);
  }, [apkPath]);

  // Clear copy feedback timeout on unmount
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Debounce live class search query
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedClassQuery(classQuery.trim());
    }, 220);
    return () => window.clearTimeout(timer);
  }, [classQuery]);

  const mergeKnownDex = useCallback((names: string[]) => {
    if (names.length === 0) return;
    setKnownDexFiles((prev) => {
      const merged = new Set(prev);
      let changed = false;
      for (const name of names) {
        if (name && !merged.has(name)) {
          merged.add(name);
          changed = true;
        }
      }
      if (!changed) return prev;
      return Array.from(merged).sort(compareDexNames);
    });
  }, []);

  const fetchClasses = useCallback(
    async (query: string) => {
      const reqId = ++classReqIdRef.current;
      setClassesLoading(true);
      setClassesError(null);
      try {
        const result = await list_dex_classes(apkPath, query ? query : null);
        if (reqId !== classReqIdRef.current) return;
        setClasses(result);
        mergeKnownDex(result.map((c) => c.dex_name));
      } catch (err) {
        if (reqId !== classReqIdRef.current) return;
        setClassesError(formatApiError(err));
      } finally {
        if (reqId === classReqIdRef.current) {
          setClassesLoading(false);
        }
      }
    },
    [apkPath, mergeKnownDex],
  );

  useEffect(() => {
    if (!apkPath) return;
    void fetchClasses(debouncedClassQuery);
  }, [apkPath, debouncedClassQuery, fetchClasses]);

  const loadSmaliForClass = useCallback(
    async (cls: DexClassSummary) => {
      const reqId = ++smaliReqIdRef.current;
      setSelectedClass(cls);
      setSmaliLoading(true);
      setSmaliError(null);
      setCopiedSmali(false);
      if (typeof window !== "undefined" && window.innerWidth <= 860) {
        window.requestAnimationFrame(() => {
          smaliPaneRef.current?.scrollIntoView({
            behavior: "smooth",
            block: "start",
          });
        });
      }
      try {
        const code = await disassemble_dex_class(
          apkPath,
          cls.dex_name,
          cls.class_descriptor,
        );
        if (reqId !== smaliReqIdRef.current) return;
        setSmaliCode(code);
      } catch (err) {
        if (reqId !== smaliReqIdRef.current) return;
        const msg = formatApiError(err);
        setSmaliError(msg);
        setSmaliCode(null);
        onNotify(
          "error",
          `Не удалось дизассемблировать ${cls.simple_name}: ${msg}`,
        );
      } finally {
        if (reqId === smaliReqIdRef.current) {
          setSmaliLoading(false);
        }
      }
    },
    [apkPath, onNotify],
  );

  // Per-DEX class counts for chips
  const dexClassCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const cls of classes) {
      counts.set(cls.dex_name, (counts.get(cls.dex_name) ?? 0) + 1);
    }
    return counts;
  }, [classes]);

  const dexChipList = useMemo(() => {
    const names = new Set(knownDexFiles);
    for (const cls of classes) {
      if (cls.dex_name) names.add(cls.dex_name);
    }
    return Array.from(names).sort(compareDexNames);
  }, [knownDexFiles, classes]);

  const filteredClasses = useMemo(() => {
    if (selectedDexFilter === "ALL") return classes;
    return classes.filter((c) => c.dex_name === selectedDexFilter);
  }, [classes, selectedDexFilter]);

  const packageGroups = useMemo<PackageGroup[]>(() => {
    const map = new Map<string, DexClassSummary[]>();
    for (const cls of filteredClasses) {
      const pkg = cls.package_name || "";
      const list = map.get(pkg);
      if (list) {
        list.push(cls);
      } else {
        map.set(pkg, [cls]);
      }
    }
    const groups: PackageGroup[] = [];
    for (const [pkg, list] of map.entries()) {
      list.sort((a, b) => a.simple_name.localeCompare(b.simple_name));
      groups.push({
        packageName: pkg,
        displayName: pkg || "(корневой пакет)",
        classes: list,
      });
    }
    groups.sort((a, b) => {
      if (!a.packageName && b.packageName) return 1;
      if (a.packageName && !b.packageName) return -1;
      return a.packageName.localeCompare(b.packageName);
    });
    return groups;
  }, [filteredClasses]);

  // Auto-expand packages when searching or when there are few packages
  useEffect(() => {
    if (packageGroups.length === 0) return;
    setExpandedPackages((prev) => {
      const next: Record<string, boolean> = { ...prev };
      const shouldAutoExpandAll =
        debouncedClassQuery.length > 0 || packageGroups.length <= 8;
      let changed = false;
      packageGroups.forEach((group, idx) => {
        if (shouldAutoExpandAll) {
          if (!next[group.packageName]) {
            next[group.packageName] = true;
            changed = true;
          }
        } else if (idx === 0 && !(group.packageName in next)) {
          next[group.packageName] = true;
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, [packageGroups, debouncedClassQuery]);

  const togglePackage = useCallback((pkgName: string) => {
    setExpandedPackages((prev) => ({
      ...prev,
      [pkgName]: !prev[pkgName],
    }));
  }, []);

  const setAllPackagesExpanded = useCallback(
    (expanded: boolean) => {
      const next: Record<string, boolean> = {};
      for (const group of packageGroups) {
        next[group.packageName] = expanded;
      }
      setExpandedPackages(next);
    },
    [packageGroups],
  );

  // Tokenize Smali code lines with memoization
  const smaliLines = useMemo(() => {
    if (smaliCode === null) return [];
    return smaliCode.split(/\r?\n/).map((line) => ({
      raw: line,
      tokens: tokenizeSmaliLine(line),
    }));
  }, [smaliCode]);

  const normalizedSmaliFilter = smaliFilter.trim().toLowerCase();

  const smaliMatchCount = useMemo(() => {
    if (!normalizedSmaliFilter) return 0;
    let count = 0;
    for (const line of smaliLines) {
      if (line.raw.toLowerCase().includes(normalizedSmaliFilter)) {
        count += 1;
      }
    }
    return count;
  }, [smaliLines, normalizedSmaliFilter]);

  const handleCopySmali = useCallback(async () => {
    if (!smaliCode) return;
    const ok = await copyTextToClipboard(smaliCode);
    if (ok) {
      setCopiedSmali(true);
      onNotify(
        "success",
        `Smali скопирован (${selectedClass?.simple_name ?? "класс"})`,
      );
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedSmali(false);
      }, 1800);
    } else {
      onNotify("error", "Не удалось скопировать Smali в буфер обмена");
    }
  }, [smaliCode, selectedClass, onNotify]);

  // --- String search & patcher handlers ---
  const executeStringSearch = useCallback(
    async (query: string, regex: boolean) => {
      const reqId = ++stringReqIdRef.current;
      setStringsLoading(true);
      setStringsError(null);
      setHasSearchedStrings(true);
      setLastStringSearch({ query, regex });
      try {
        const hits = await search_dex_strings(apkPath, query, regex);
        if (reqId !== stringReqIdRef.current) return;
        setStringHits(hits);
        mergeKnownDex(hits.map((h) => h.dex_name));
        setStringDexFilter((prev) => {
          if (prev === "ALL") return prev;
          return hits.some((h) => h.dex_name === prev) ? prev : "ALL";
        });
      } catch (err) {
        if (reqId !== stringReqIdRef.current) return;
        const msg = formatApiError(err);
        setStringsError(msg);
        onNotify("error", `Ошибка поиска строк DEX: ${msg}`);
      } finally {
        if (reqId === stringReqIdRef.current) {
          setStringsLoading(false);
        }
      }
    },
    [apkPath, mergeKnownDex, onNotify],
  );

  const handleStringSearchSubmit = useCallback(
    (e: FormEvent) => {
      e.preventDefault();
      void executeStringSearch(stringQuery, useRegex);
    },
    [executeStringSearch, stringQuery, useRegex],
  );

  const stringHitDexCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const hit of stringHits) {
      counts.set(hit.dex_name, (counts.get(hit.dex_name) ?? 0) + 1);
    }
    return counts;
  }, [stringHits]);

  const stringHitDexList = useMemo(
    () => Array.from(stringHitDexCounts.keys()).sort(compareDexNames),
    [stringHitDexCounts],
  );

  const filteredStringHits = useMemo(() => {
    if (stringDexFilter === "ALL") return stringHits;
    return stringHits.filter((h) => h.dex_name === stringDexFilter);
  }, [stringHits, stringDexFilter]);

  const handleSelectStringHit = useCallback((hit: DexStringHit) => {
    setSelectedStringKey(stringHitKey(hit));
    setFindText(hit.value);
    setReplaceText(hit.value);
    setPatchDexName(hit.dex_name);
    setPatchError(null);
    window.requestAnimationFrame(() => {
      replaceInputRef.current?.focus();
      replaceInputRef.current?.select();
    });
  }, []);

  const handleCopyStringHit = useCallback(
    async (value: string) => {
      const ok = await copyTextToClipboard(value);
      if (ok) {
        onNotify("info", "Строка скопирована в буфер обмена");
      } else {
        onNotify("error", "Не удалось скопировать строку");
      }
    },
    [onNotify],
  );

  const handleApplyPatch = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      if (!findText) {
        setPatchError("Укажите исходную строку в поле «Найти».");
        return;
      }
      if (findText === replaceText) {
        setPatchError("Строка замены совпадает с исходной строкой.");
        return;
      }

      setPatching(true);
      setPatchError(null);
      try {
        const targetDex = patchDexName || null;
        const stats = await replace_dex_strings(
          apkPath,
          targetDex,
          findText,
          replaceText,
          autoSign,
        );
        setLastPatchResult({
          stats,
          autoSigned: autoSign,
          dexTarget: targetDex ?? "Все DEX-файлы",
        });

        const statsSummary = formatOpStats("Патч DEX применён", stats);
        const signSuffix = autoSign ? " • APK переподписан" : "";
        onNotify("success", `${statsSummary}${signSuffix}`);
        onRefreshPanes();

        // Refresh active string search results and cached class/Smali views
        if (lastStringSearch) {
          void executeStringSearch(lastStringSearch.query, lastStringSearch.regex);
        } else if (stringQuery) {
          void executeStringSearch(stringQuery, useRegex);
        }
        void fetchClasses(debouncedClassQuery);
        if (selectedClass) {
          void loadSmaliForClass(selectedClass);
        }
      } catch (err) {
        const msg = formatApiError(err);
        setPatchError(msg);
        onNotify("error", `Ошибка патча строк DEX: ${msg}`);
      } finally {
        setPatching(false);
      }
    },
    [
      apkPath,
      autoSign,
      debouncedClassQuery,
      executeStringSearch,
      fetchClasses,
      findText,
      lastStringSearch,
      loadSmaliForClass,
      onNotify,
      onRefreshPanes,
      patchDexName,
      replaceText,
      selectedClass,
      stringQuery,
      useRegex,
    ],
  );

  const selectedClassKeyValue = selectedClass ? classKey(selectedClass) : null;
  const allPatchDexOptions = useMemo(() => {
    const names = new Set(dexChipList);
    for (const name of stringHitDexList) names.add(name);
    if (patchDexName) names.add(patchDexName);
    return Array.from(names).sort(compareDexNames);
  }, [dexChipList, stringHitDexList, patchDexName]);

  return (
    <div className="dex-tab">

      {/* Top Bar: MD3 SegmentedButton + Context Summary */}
      <div className="dex-tab__topbar">
        <div
          className="dex-segmented"
          role="tablist"
          aria-label="Режим обозревателя DEX"
        >
          <button
            type="button"
            role="tab"
            aria-selected={subView === "classes"}
            className={`dex-segmented__btn ${subView === "classes" ? "is-selected" : ""}`}
            onClick={() => setSubView("classes")}
          >
            {subView === "classes" ? <Check size={14} /> : <FileCode2 size={14} />}
            <span>Классы / Smali</span>
            {classes.length > 0 && (
              <span className="dex-segmented__badge">{classes.length}</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subView === "strings"}
            className={`dex-segmented__btn ${subView === "strings" ? "is-selected" : ""}`}
            onClick={() => setSubView("strings")}
          >
            {subView === "strings" ? <Check size={14} /> : <Languages size={14} />}
            <span>Строки / Патч</span>
            {hasSearchedStrings && (
              <span className="dex-segmented__badge">{stringHits.length}</span>
            )}
          </button>
        </div>

        <div className="dex-tab__meta" title={apkPath}>
          <span className="dex-meta-pill">
            <Cpu size={12} />
            <span>DEX</span>
          </span>
          <span className="dex-meta-filename mono">
            {getPathBasename(apkPath)}
          </span>
          {dexChipList.length > 0 && (
            <span className="dex-meta-count">
              {pluralizeRu(dexChipList.length, "DEX", "DEX", "DEX")}
            </span>
          )}
        </div>
      </div>

      {/* Sub-view 1: Classes & Smali */}
      {subView === "classes" && (
        <div className="dex-view dex-view--classes">
          {/* Search & DEX Filter Chips */}
          <div className="dex-toolbar-card">
            <div className="dex-search-row">
              <div className="dex-input-wrap">
                <span className="dex-input-icon" aria-hidden="true">
                  <Search size={15} />
                </span>
                <input
                  type="text"
                  className="dex-input"
                  value={classQuery}
                  onChange={(e) => setClassQuery(e.target.value)}
                  placeholder="Поиск класса, пакета или дескриптора..."
                  aria-label="Поиск классов DEX"
                />
                {classQuery && (
                  <button
                    type="button"
                    className="dex-input-clear"
                    onClick={() => setClassQuery("")}
                    aria-label="Очистить поиск"
                    title="Очистить"
                  >
                    <X size={14} />
                  </button>
                )}
              </div>

              <button
                type="button"
                className="dex-tonal-btn"
                onClick={() => void fetchClasses(classQuery.trim())}
                disabled={classesLoading}
                title="Обновить список классов"
              >
                <RefreshCw size={14} />
                <span>Обновить</span>
              </button>
            </div>

            {/* DEX Filter Chips */}
            <div
              className="dex-chips-row"
              role="group"
              aria-label="Фильтр по DEX-файлам"
            >
              <button
                type="button"
                className={`dex-chip ${selectedDexFilter === "ALL" ? "is-selected" : ""}`}
                onClick={() => setSelectedDexFilter("ALL")}
              >
                {selectedDexFilter === "ALL" && <Check size={13} />}
                <span>Все</span>
                <span className="dex-chip__count">{classes.length}</span>
              </button>
              {dexChipList.map((dexName) => {
                const isSelected = selectedDexFilter === dexName;
                const count = dexClassCounts.get(dexName) ?? 0;
                return (
                  <button
                    key={dexName}
                    type="button"
                    className={`dex-chip ${isSelected ? "is-selected" : ""}`}
                    onClick={() => setSelectedDexFilter(dexName)}
                  >
                    {isSelected && <Check size={13} />}
                    <span className="mono">{dexName}</span>
                    <span className="dex-chip__count">{count}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Split Workspace: Package/Class Tree + Smali Viewer */}
          <div className="dex-split-classes">
            {/* Left: Package Tree */}
            <section
              className="dex-pane dex-tree-pane"
              aria-label="Дерево классов DEX"
            >
              <div className="dex-pane__header">
                <span className="dex-pane__title">
                  {pluralizeRu(packageGroups.length, "пакет", "пакета", "пакетов")}{" "}
                  •{" "}
                  {pluralizeRu(
                    filteredClasses.length,
                    "класс",
                    "класса",
                    "классов",
                  )}
                </span>
                {packageGroups.length > 0 && (
                  <div className="dex-pane__actions">
                    <button
                      type="button"
                      className="dex-text-btn"
                      onClick={() => setAllPackagesExpanded(true)}
                    >
                      Развернуть
                    </button>
                    <button
                      type="button"
                      className="dex-text-btn"
                      onClick={() => setAllPackagesExpanded(false)}
                    >
                      Свернуть
                    </button>
                  </div>
                )}
              </div>

              <div className="dex-pane__body">
                {classesLoading && classes.length === 0 ? (
                  <div className="dex-state-box">
                    <div className="dex-spinner" />
                    <span>Загрузка классов DEX…</span>
                  </div>
                ) : classesError ? (
                  <div className="dex-error-box">
                    <strong className="dex-error-head">
                      <AlertCircle size={15} />
                      <span>Не удалось прочитать классы DEX</span>
                    </strong>
                    <p>{classesError}</p>
                    <button
                      type="button"
                      className="dex-tonal-btn"
                      onClick={() => void fetchClasses(classQuery.trim())}
                    >
                      <RefreshCw size={14} />
                      <span>Повторить</span>
                    </button>
                  </div>
                ) : packageGroups.length === 0 ? (
                  <div className="dex-state-box">
                    <span>
                      {classQuery || selectedDexFilter !== "ALL"
                        ? "Классы по заданному фильтру не найдены"
                        : "В этом файле не обнаружено классов DEX"}
                    </span>
                    {(classQuery || selectedDexFilter !== "ALL") && (
                      <button
                        type="button"
                        className="dex-text-btn"
                        onClick={() => {
                          setClassQuery("");
                          setSelectedDexFilter("ALL");
                        }}
                      >
                        Сбросить фильтры
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="dex-pkg-list">
                    {packageGroups.map((group) => {
                      const isExpanded = Boolean(
                        expandedPackages[group.packageName],
                      );
                      return (
                        <div
                          key={group.packageName || "__default__"}
                          className="dex-pkg-group"
                        >
                          <button
                            type="button"
                            className="dex-pkg-header"
                            aria-expanded={isExpanded}
                            onClick={() => togglePackage(group.packageName)}
                          >
                            <ChevronRight
                              size={15}
                              className={`dex-chevron ${isExpanded ? "is-open" : ""}`}
                              aria-hidden="true"
                            />
                            <span
                              className="dex-pkg-name mono"
                              title={group.displayName}
                            >
                              {group.displayName}
                            </span>
                            <span className="dex-pkg-count">
                              {group.classes.length}
                            </span>
                          </button>

                          {isExpanded && (
                            <div className="dex-class-list">
                              {group.classes.map((cls) => {
                                const key = classKey(cls);
                                const isSelected = key === selectedClassKeyValue;
                                return (
                                  <button
                                    key={key}
                                    type="button"
                                    className={`dex-class-row ${isSelected ? "is-selected" : ""}`}
                                    onClick={() => void loadSmaliForClass(cls)}
                                    title={`${cls.class_descriptor} (${cls.dex_name})`}
                                  >
                                    <div className="dex-class-row__top">
                                      <span className="dex-class-name mono">
                                        {cls.simple_name}
                                      </span>
                                      {selectedDexFilter === "ALL" &&
                                        dexChipList.length > 1 && (
                                          <span className="dex-mini-tag mono">
                                            {cls.dex_name}
                                          </span>
                                        )}
                                    </div>
                                    <div className="dex-class-row__meta">
                                      {cls.access_flags && (
                                        <span className="dex-flag-pill">
                                          {cls.access_flags}
                                        </span>
                                      )}
                                      <span
                                        className="dex-stat-pill mono"
                                        title={`Полей: ${cls.field_count}`}
                                      >
                                        F:{cls.field_count}
                                      </span>
                                      <span
                                        className="dex-stat-pill mono"
                                        title={`Методов: ${cls.method_count}`}
                                      >
                                        M:{cls.method_count}
                                      </span>
                                    </div>
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>

            {/* Right: Smali Disassembler Viewer */}
            <section
              ref={smaliPaneRef}
              className="dex-pane dex-smali-pane"
              aria-label="Просмотрщик Smali"
            >
              {!selectedClass ? (
                <div className="dex-state-box dex-state-box--tall">
                  <FileCode2 size={28} />
                  <strong>Выберите класс для дизассемблирования</strong>
                  <span>
                    Нажмите на любой класс в дереве, чтобы просмотреть байткод
                    Smali
                  </span>
                </div>
              ) : (
                <>
                  <div className="dex-smali-header">
                    <div className="dex-smali-title-group">
                      <div className="dex-smali-title-row">
                        <strong className="dex-smali-classname mono">
                          {selectedClass.simple_name}
                        </strong>
                        <span className="dex-mini-tag mono">
                          {selectedClass.dex_name}
                        </span>
                        {selectedClass.access_flags && (
                          <span className="dex-flag-pill">
                            {selectedClass.access_flags}
                          </span>
                        )}
                      </div>
                      <div
                        className="dex-smali-descriptor mono"
                        title={selectedClass.class_descriptor}
                      >
                        {selectedClass.class_descriptor}
                        {selectedClass.superclass
                          ? ` extends ${selectedClass.superclass}`
                          : ""}
                      </div>
                      <div className="dex-smali-stats mono">
                        <span>F:{selectedClass.field_count}</span>
                        <span>•</span>
                        <span>M:{selectedClass.method_count}</span>
                        {smaliCode !== null && (
                          <>
                            <span>•</span>
                            <span>
                              {pluralizeRu(
                                smaliLines.length,
                                "строка",
                                "строки",
                                "строк",
                              )}
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="dex-smali-controls">
                      <div className="dex-smali-search">
                        <Search
                          size={14}
                          className="dex-smali-search__icon"
                          aria-hidden="true"
                        />
                        <input
                          type="text"
                          className="dex-smali-search__input"
                          value={smaliFilter}
                          onChange={(e) => setSmaliFilter(e.target.value)}
                          placeholder="Подсветить в Smali…"
                          aria-label="Поиск внутри Smali"
                        />
                        {normalizedSmaliFilter && (
                          <span className="dex-smali-search__count mono">
                            {smaliMatchCount}
                          </span>
                        )}
                      </div>

                      <button
                        type="button"
                        className="dex-filled-btn"
                        onClick={() => void handleCopySmali()}
                        disabled={!smaliCode || smaliLoading}
                      >
                        {copiedSmali ? <Check size={14} /> : <Copy size={14} />}
                        <span>{copiedSmali ? "Скопировано" : "Smali"}</span>
                      </button>
                    </div>
                  </div>

                  <div className="dex-smali-viewport">
                    {smaliLoading ? (
                      <div className="dex-state-box dex-state-box--tall">
                        <div className="dex-spinner" />
                        <span>
                          Дизассемблирование {selectedClass.simple_name}…
                        </span>
                      </div>
                    ) : smaliError ? (
                      <div className="dex-error-box">
                        <strong className="dex-error-head">
                          <AlertCircle size={15} />
                          <span>Ошибка дизассемблирования</span>
                        </strong>
                        <p>{smaliError}</p>
                        <button
                          type="button"
                          className="dex-tonal-btn"
                          onClick={() => void loadSmaliForClass(selectedClass)}
                        >
                          <RefreshCw size={14} />
                          <span>Повторить</span>
                        </button>
                      </div>
                    ) : (
                      <div
                        className="dex-smali-code mono"
                        role="region"
                        aria-label="Код Smali"
                      >
                        {smaliLines.map((lineObj, index) => {
                          const isMatch =
                            normalizedSmaliFilter.length > 0 &&
                            lineObj.raw
                              .toLowerCase()
                              .includes(normalizedSmaliFilter);
                          return (
                            <div
                              key={index}
                              className={`dex-smali-line ${isMatch ? "is-highlight" : ""}`}
                            >
                              <span
                                className="dex-smali-ln"
                                aria-hidden="true"
                              >
                                {index + 1}
                              </span>
                              <span className="dex-smali-content">
                                {lineObj.tokens.map((tok, tokIdx) => (
                                  <span
                                    key={tokIdx}
                                    className={
                                      tok.kind === "plain"
                                        ? undefined
                                        : `dex-syn-${tok.kind}`
                                    }
                                  >
                                    {tok.text}
                                  </span>
                                ))}
                                {lineObj.raw === "" ? "\u00A0" : null}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              )}
            </section>
          </div>
        </div>
      )}

      {/* Sub-view 2: DEX Strings & Patcher */}
      {subView === "strings" && (
        <div className="dex-view dex-view--strings">
          {/* String Search Bar + Regex Toggle */}
          <form className="dex-toolbar-card" onSubmit={handleStringSearchSubmit}>
            <div className="dex-search-row">
              <div className="dex-input-wrap">
                <span className="dex-input-icon" aria-hidden="true">
                  <Search size={15} />
                </span>
                <input
                  type="text"
                  className="dex-input mono"
                  value={stringQuery}
                  onChange={(e) => setStringQuery(e.target.value)}
                  placeholder={
                    useRegex
                      ? "Регулярное выражение (https?://[^\\s]+)"
                      : "Поиск строк DEX (URL, токены, названия)..."
                  }
                  aria-label="Поиск строк DEX"
                />
                {stringQuery && (
                  <button
                    type="button"
                    className="dex-input-clear"
                    onClick={() => setStringQuery("")}
                    aria-label="Очистить запрос"
                    title="Очистить"
                  >
                    <X size={14} />
                  </button>
                )}
              </div>

              <div className="dex-search-actions">
                <button
                  type="button"
                  className={`dex-chip dex-regex-chip ${useRegex ? "is-selected" : ""}`}
                  aria-pressed={useRegex}
                  onClick={() => setUseRegex((v) => !v)}
                  title="Включить или выключить регулярные выражения (Regex)"
                >
                  {useRegex && <Check size={13} />}
                  <span className="mono">.*</span>
                  <span>Regex</span>
                </button>

                <button
                  type="submit"
                  className="dex-filled-btn"
                  disabled={stringsLoading}
                >
                  <Search size={14} />
                  <span>{stringsLoading ? "Поиск…" : "Найти"}</span>
                </button>
              </div>
            </div>

            {stringHitDexList.length > 1 && (
              <div
                className="dex-chips-row"
                role="group"
                aria-label="Фильтр найденных строк по DEX"
              >
                <button
                  type="button"
                  className={`dex-chip ${stringDexFilter === "ALL" ? "is-selected" : ""}`}
                  onClick={() => setStringDexFilter("ALL")}
                >
                  {stringDexFilter === "ALL" && <Check size={13} />}
                  <span>Все DEX</span>
                  <span className="dex-chip__count">{stringHits.length}</span>
                </button>
                {stringHitDexList.map((dexName) => {
                  const isSelected = stringDexFilter === dexName;
                  return (
                    <button
                      key={dexName}
                      type="button"
                      className={`dex-chip ${isSelected ? "is-selected" : ""}`}
                      onClick={() => setStringDexFilter(dexName)}
                    >
                      {isSelected && <Check size={13} />}
                      <span className="mono">{dexName}</span>
                      <span className="dex-chip__count">
                        {stringHitDexCounts.get(dexName) ?? 0}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </form>

          {/* Split Workspace: Matching Strings + Patcher Form */}
          <div className="dex-split-strings">
            {/* Left: Search Results Table */}
            <section
              className="dex-pane dex-strings-pane"
              aria-label="Найденные строки DEX"
            >
              <div className="dex-pane__header">
                <span className="dex-pane__title">
                  {hasSearchedStrings
                    ? `Найдено: ${pluralizeRu(filteredStringHits.length, "строка", "строки", "строк")}`
                    : "Строки DEX"}
                </span>
                <span className="dex-pane__hint">
                  Нажмите для подстановки в патчер
                </span>
              </div>

              <div className="dex-pane__body">
                {stringsLoading ? (
                  <div className="dex-state-box dex-state-box--tall">
                    <div className="dex-spinner" />
                    <span>Поиск строк в DEX-файлах…</span>
                  </div>
                ) : stringsError ? (
                  <div className="dex-error-box">
                    <strong className="dex-error-head">
                      <AlertCircle size={15} />
                      <span>Ошибка поиска</span>
                    </strong>
                    <p>{stringsError}</p>
                    <button
                      type="button"
                      className="dex-tonal-btn"
                      onClick={() =>
                        void executeStringSearch(stringQuery, useRegex)
                      }
                    >
                      <RefreshCw size={14} />
                      <span>Повторить</span>
                    </button>
                  </div>
                ) : !hasSearchedStrings ? (
                  <div className="dex-state-box dex-state-box--tall">
                    <Languages size={28} />
                    <strong>Поиск по строковому пулу DEX</strong>
                    <span>
                      Введите подстроку или регулярное выражение и нажмите
                      «Найти»
                    </span>
                  </div>
                ) : filteredStringHits.length === 0 ? (
                  <div className="dex-state-box dex-state-box--tall">
                    <span>Совпадений не найдено</span>
                  </div>
                ) : (
                  <div className="dex-string-list">
                    {filteredStringHits.map((hit) => {
                      const key = stringHitKey(hit);
                      const isSelected = key === selectedStringKey;
                      return (
                        <div
                          key={key}
                          className={`dex-string-row ${isSelected ? "is-selected" : ""}`}
                          role="button"
                          tabIndex={0}
                          onClick={() => handleSelectStringHit(hit)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              handleSelectStringHit(hit);
                            }
                          }}
                        >
                          <div className="dex-string-row__meta">
                            <span className="dex-mini-tag mono">
                              {hit.dex_name}
                            </span>
                            <span className="dex-index-tag mono">
                              #{hit.index}
                            </span>
                            <button
                              type="button"
                              className="dex-icon-btn"
                              title="Копировать значение строки"
                              aria-label="Копировать значение строки"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleCopyStringHit(hit.value);
                              }}
                            >
                              <Copy size={13} />
                            </button>
                          </div>
                          <div className="dex-string-row__value mono">
                            {hit.value === "" ? (
                              <span className="dex-muted-italic">
                                (пустая строка)
                              </span>
                            ) : (
                              hit.value
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>

            {/* Right: DEX String Patcher Form */}
            <aside
              className="dex-pane dex-patcher-pane"
              aria-label="Форма патчера строк DEX"
            >
              <div className="dex-pane__header">
                <span className="dex-pane__title">Патчер строк DEX</span>
                {selectedStringKey && (
                  <span className="dex-mini-tag mono">{selectedStringKey}</span>
                )}
              </div>

              <form className="dex-patcher-form" onSubmit={handleApplyPatch}>
                <p className="dex-patcher-desc">
                  Заменяет вхождения строки в пуле DEX с пересчётом контрольных
                  сумм.
                </p>

                <label className="dex-field">
                  <span className="dex-field__label">Найти</span>
                  <textarea
                    className="dex-textarea mono"
                    rows={3}
                    value={findText}
                    onChange={(e) => {
                      setFindText(e.target.value);
                      setPatchError(null);
                    }}
                    placeholder="Исходная строка в DEX…"
                    required
                  />
                </label>

                <label className="dex-field">
                  <span className="dex-field__label">Заменить на</span>
                  <textarea
                    ref={replaceInputRef}
                    className="dex-textarea mono"
                    rows={3}
                    value={replaceText}
                    onChange={(e) => {
                      setReplaceText(e.target.value);
                      setPatchError(null);
                    }}
                    placeholder="Новое значение строки…"
                  />
                </label>

                <label className="dex-field">
                  <span className="dex-field__label">Область замены (DEX)</span>
                  <select
                    className="dex-select mono"
                    value={patchDexName}
                    onChange={(e) => setPatchDexName(e.target.value)}
                  >
                    <option value="">Все DEX-файлы</option>
                    {allPatchDexOptions.map((dexName) => (
                      <option key={dexName} value={dexName}>
                        {dexName}
                      </option>
                    ))}
                  </select>
                </label>

                {/* MD3 Switch: Автоподпись APK */}
                <div className="dex-switch-row">
                  <div className="dex-switch-row__text">
                    <span className="dex-switch-row__title">
                      Автоподпись APK
                    </span>
                    <span className="dex-switch-row__sub">
                      Переподписать и выровнять APK после патча
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={autoSign}
                    aria-label="Автоподпись APK"
                    className={`dex-md3-switch ${autoSign ? "is-checked" : ""}`}
                    onClick={() => setAutoSign((v) => !v)}
                  >
                    <span className="dex-md3-switch__thumb" />
                  </button>
                </div>

                {patchError && (
                  <div className="dex-inline-error" role="alert">
                    {patchError}
                  </div>
                )}

                <div className="dex-patcher-actions">
                  <button
                    type="submit"
                    className="dex-filled-btn dex-filled-btn--grow"
                    disabled={patching || !findText}
                  >
                    <Save size={14} />
                    <span>
                      {patching ? "Применение…" : "Применить патч"}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="dex-outlined-btn"
                    disabled={patching}
                    onClick={() => {
                      setFindText("");
                      setReplaceText("");
                      setPatchDexName("");
                      setSelectedStringKey(null);
                      setPatchError(null);
                    }}
                  >
                    <RotateCcw size={14} />
                    <span>Сброс</span>
                  </button>
                </div>

                {lastPatchResult && (
                  <div className="dex-patch-result" role="status">
                    <div className="dex-patch-result__title">
                      <Check size={15} />
                      <span>Последний патч выполнен</span>
                    </div>
                    <div className="dex-patch-result__grid">
                      <span>Цель:</span>
                      <span className="mono">{lastPatchResult.dexTarget}</span>
                      <span>Файлов:</span>
                      <span className="mono">
                        {lastPatchResult.stats.processed_files}
                      </span>
                      {lastPatchResult.stats.processed_dirs > 0 && (
                        <>
                          <span>Папок:</span>
                          <span className="mono">
                            {lastPatchResult.stats.processed_dirs}
                          </span>
                        </>
                      )}
                      <span>Объём:</span>
                      <span className="mono">
                        {formatBytes(lastPatchResult.stats.total_bytes)}
                      </span>
                      <span>Автоподпись:</span>
                      <span>{lastPatchResult.autoSigned ? "Да" : "Нет"}</span>
                    </div>
                  </div>
                )}
              </form>
            </aside>
          </div>
        </div>
      )}
    </div>
  );
}


export default DexExplorerTab;
