/**
 * Generate the Phase 1/2 Rust protocol artifacts for `apps/desktop-rune/crates/dsh-protocol`.
 *
 * Sources (single source of truth, shared with the TypeScript Client artifacts):
 * - Remote method descriptors come from the Typert host FaceModel (`WorkspaceAnalyzer`), the
 *   same model `FaceModelEmitter` uses for `typert.remote-client.*`.
 * - Rust wire types come from the TypeScript type checker on the exported type declarations
 *   listed in `crates/dsh-protocol/rust-protocol.manifest.json` (the same declarations the
 *   generated TS declarations reference).
 *
 * Output: `crates/dsh-protocol/src/generated/**` + `contract-manifest.sha256` (SHA-256 of
 * every generated file, relative to `crates/dsh-protocol`).
 *
 * Usage:
 *   tsx scripts/generate-rust-protocol.ts            # generate + rewrite manifest
 *   tsx scripts/generate-rust-protocol.ts --check    # drift check only (exit 1 on drift)
 *   tsx scripts/generate-rust-protocol.ts --root DIR # alternative repository root
 *
 * Determinism: output depends only on the TypeScript sources and the manifest; no timestamps,
 * absolute paths or environment values are written. Unsupported constructs fall back to
 * `serde_json::Value` and are recorded in the generated `OPAQUE_TYPES` list.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { WorkspaceAnalyzer } from '../packages/typert/generator/src/analyzer.ts'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = resolve(SCRIPT_DIR, '..')

interface TypeSource { readonly module: string; readonly exports: readonly string[] }
interface Manifest {
  readonly version: number
  readonly generator: string
  readonly output: string
  readonly contract: string
  readonly contractManifest: string
  readonly namespaces: readonly string[]
  readonly typeSources: readonly TypeSource[]
}

const DERIVE = '#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]'
const VALUE = 'serde_json::Value'
const MAX_FILE_LINES = 760

const RUST_KEYWORDS = new Set([
  'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum', 'extern', 'false', 'fn',
  'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self',
  'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while', 'abstract', 'become',
  'box', 'do', 'final', 'macro', 'override', 'priv', 'typeof', 'unsized', 'virtual', 'yield', 'try', 'gen',
])

function parseArgs(): { root: string; check: boolean } {
  const args = process.argv.slice(2)
  let root = DEFAULT_ROOT
  let check = false
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--check') check = true
    else if (arg === '--root') root = resolve(args[++index] ?? '')
    else throw new Error(`unknown argument ${arg}`)
  }
  return { root, check }
}

function pascalCase(raw: string): string {
  const words = raw
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  const joined = words.map(word => word.charAt(0).toUpperCase() + word.slice(1)).join('')
  return /^[0-9]/.test(joined) || joined === '' ? `T${joined}` : joined
}

function snakeCase(raw: string): string {
  const spaced = raw
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
  const lowered = spaced.toLowerCase().replace(/_+/g, '_').replace(/^_+|_+$/g, '')
  let ident = lowered === '' ? 'field' : lowered
  if (/^[0-9]/.test(ident)) ident = `f_${ident}`
  if (RUST_KEYWORDS.has(ident)) ident = `${ident}_`
  return ident
}

function rustString(value: string): string {
  return JSON.stringify(value)
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

interface Rendered { rust: string; nullable: boolean }

class TypeEmitter {
  private readonly entries = new Map<string, { name: string; key: string; decl: string; refs: Set<string>; origin: string }>()
  private readonly usedNames = new Map<string, string>()
  private readonly opaque = new Map<string, string>()
  private readonly fallbacks: string[] = []
  private readonly activeAnonymous = new Set<string>()
  private refs: Set<string> | null = null
  private moduleHint = ''

  constructor(
    private readonly root: string,
    private readonly program: ts.Program,
    private readonly checker: ts.TypeChecker,
  ) {}

  private use(name: string): void {
    if (this.refs !== null) this.refs.add(name)
  }

  private fallback(context: string, reason: string): void {
    this.fallbacks.push(`${context}: ${reason}`)
  }

  private allocateName(preferred: string, key: string): string {
    const base = pascalCase(preferred) || 'Generated'
    let name = base
    let index = 2
    while (this.usedNames.has(name) && this.usedNames.get(name) !== key) {
      name = `${base}${index}`
      index += 1
    }
    this.usedNames.set(name, key)
    return name
  }

  private register(key: string, name: string, origin: string, render: () => string): string {
    const existing = this.entries.get(key)
    if (existing !== undefined) {
      this.use(existing.name)
      return existing.name
    }
    const previousRefs = this.refs
    const previousModule = this.moduleHint
    const entry = { name, key, decl: '', refs: new Set<string>(), origin }
    this.entries.set(key, entry)
    this.refs = entry.refs
    this.moduleHint = origin
    try {
      entry.decl = render()
    } finally {
      this.refs = previousRefs
      this.moduleHint = previousModule
    }
    this.use(name)
    return name
  }

  private registerAnonymous(type: ts.Type, hint: string): string {
    const key = `anon:${hint}`
    const existing = this.entries.get(key)
    if (existing !== undefined) {
      this.use(existing.name)
      return existing.name
    }
    // Generic instantiations are rendered structurally, so a recursive instantiation
    // (for example `ChunkedList<T>` with a `previous` link) would otherwise recurse
    // forever under ever-growing field hints. Reuse the same opaque alias at every
    // depth of the active recursion instead of expanding it.
    const structural = this.checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation)
    if (this.activeAnonymous.has(structural)) {
      const opaqueKey = `anon-opaque:${structural}`
      const opaqueExisting = this.entries.get(opaqueKey)
      if (opaqueExisting !== undefined) {
        this.use(opaqueExisting.name)
        return opaqueExisting.name
      }
      const opaqueName = this.allocateName(`${hint}Recursive`, opaqueKey)
      this.opaque.set(opaqueName, 'recursive anonymous/generic type')
      return this.register(opaqueKey, opaqueName, this.moduleHint, () => `pub type ${opaqueName} = ${VALUE};`)
    }
    const name = this.allocateName(hint, key)
    this.activeAnonymous.add(structural)
    try {
      return this.register(key, name, this.moduleHint, () => this.renderTopLevel(type, name, key))
    } finally {
      this.activeAnonymous.delete(structural)
    }
  }

  private registerStringEnum(values: readonly string[], hint: string, forcedName?: string): string {
    const sorted = [...new Set(values)].sort()
    const key = `strenum:${hint}:${sorted.join('|')}`
    const existing = this.entries.get(key)
    if (existing !== undefined) {
      this.use(existing.name)
      return existing.name
    }
    const name = forcedName ?? this.allocateName(hint, key)
    return this.register(key, name, this.moduleHint, () => {
      const variants = sorted.map(value => `    #[serde(rename = ${rustString(value)})]\n    ${pascalCase(value)},`)
      return `${DERIVE}\npub enum ${name} {\n${variants.join('\n')}\n}`
    })
  }

  private symbolName(type: ts.Type): string | undefined {
    const symbol = type.aliasSymbol ?? type.symbol
    return symbol?.name
  }

  private isUserSymbol(symbol: ts.Symbol | undefined): symbol is ts.Symbol {
    if (symbol === undefined) return false
    if (symbol.name === '' || symbol.name.startsWith('__')) return false
    const declarations = symbol.declarations ?? []
    if (declarations.length === 0) return false
    return declarations.some(decl => {
      const file = decl.getSourceFile()
      if (this.program.isSourceFileDefaultLibrary(file)) return false
      const name = file.fileName.split(sep).join('/')
      if (name.includes('/node_modules/typescript/') || name.includes('/node_modules/@types/')) return false
      return true
    })
  }

  private registerNamed(symbol: ts.Symbol, declaredType: ts.Type): string {
    const decl = symbol.valueDeclaration ?? symbol.declarations?.[0]
    const sourceFileName = decl?.getSourceFile().fileName ?? ''
    const modulePath = relative(this.root, sourceFileName).split(sep).join('/')
    const key = `named:${modulePath}#${symbol.name}:${decl?.pos ?? 0}`
    const existing = this.entries.get(key)
    if (existing !== undefined) {
      this.use(existing.name)
      return existing.name
    }
    const name = this.allocateName(symbol.name, key)
    return this.register(key, name, modulePath, () => this.renderTopLevel(declaredType, name, key))
  }

  /** Render one TS type into a Rust type reference. */
  renderType(rawType: ts.Type, hint: string): Rendered {
    // TypeScript models `boolean` as the union `true | false`; keep it a Rust bool.
    if (rawType.flags & ts.TypeFlags.BooleanLike) return { rust: 'bool', nullable: false }
    if (rawType.isUnion() && rawType.types.length === 2 && rawType.types.every(part => (part.flags & ts.TypeFlags.BooleanLiteral) !== 0)) {
      return { rust: 'bool', nullable: false }
    }
    const inner: ts.Type[] = []
    let nullable = false
    if (rawType.isUnion()) {
      for (const part of rawType.types) {
        if (part.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) nullable = true
        else inner.push(part)
      }
    } else if (rawType.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) {
      return { rust: VALUE, nullable: true }
    } else {
      inner.push(rawType)
    }
    if (inner.length === 0) return { rust: VALUE, nullable: true }
    if (inner.length > 1) return this.renderUnion(inner, hint, nullable)
    return this.renderSingle(inner[0]!, hint, nullable)
  }

  private renderSingle(type: ts.Type, hint: string, nullable: boolean): Rendered {
    const flags = type.flags
    if (flags & ts.TypeFlags.Any || flags & ts.TypeFlags.Unknown) return { rust: VALUE, nullable }
    if (flags & ts.TypeFlags.StringLike) return { rust: 'String', nullable }
    if (flags & ts.TypeFlags.NumberLike) return { rust: 'f64', nullable }
    if (flags & ts.TypeFlags.BooleanLike) return { rust: 'bool', nullable }
    if (flags & (ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.VoidLike | ts.TypeFlags.Never | ts.TypeFlags.TypeParameter)) {
      this.fallback(hint, 'unsupported primitive/type parameter')
      return { rust: VALUE, nullable }
    }
    if (flags & ts.TypeFlags.EnumLike) {
      this.fallback(hint, 'TypeScript enum')
      return { rust: VALUE, nullable }
    }
    if (type.isUnion()) {
      const rendered = this.renderType(type, hint)
      return { rust: rendered.rust, nullable: rendered.nullable || nullable }
    }
    if (type.isIntersection()) {
      const constituent = type.types.find(part => part.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike))
      if (constituent !== undefined) {
        const inner = this.renderSingle(constituent, hint, nullable)
        return { rust: inner.rust, nullable: inner.nullable || nullable }
      }
      const objectPart = type.types.find(part => (part.flags & ts.TypeFlags.Object) !== 0 && !this.symbolName(part)?.startsWith('__'))
      if (objectPart !== undefined) {
        const inner = this.renderSingle(objectPart, hint, nullable)
        return { rust: inner.rust, nullable: inner.nullable || nullable }
      }
      this.fallback(hint, 'unsupported intersection')
      return { rust: VALUE, nullable }
    }
    if (this.checker.isArrayType(type)) {
      const element = this.checker.getTypeArguments(type as ts.TypeReference)[0]
      if (element === undefined) return { rust: `Vec<${VALUE}>`, nullable }
      const rendered = this.renderType(element, `${hint}Item`)
      return { rust: `Vec<${rendered.nullable ? `Option<${rendered.rust}>` : rendered.rust}>`, nullable }
    }
    if (this.checker.isTupleType(type)) {
      this.fallback(hint, 'tuple')
      return { rust: VALUE, nullable }
    }
    const symbol = type.aliasSymbol ?? type.symbol
    const name = symbol?.name
    if (name === 'Promise' && type.aliasTypeArguments?.length === 1) {
      const rendered = this.renderType(type.aliasTypeArguments[0]!, hint)
      return { rust: rendered.rust, nullable: rendered.nullable || nullable }
    }
    if (name !== undefined && ['Map', 'Set', 'WeakMap', 'WeakSet', 'Date', 'RegExp', 'Function', 'Uint8Array', 'Error', 'ArrayBuffer', 'ReadonlyMap', 'ReadonlySet'].includes(name) && !this.isUserSymbol(symbol)) {
      this.fallback(hint, `builtin ${name}`)
      return { rust: VALUE, nullable }
    }
    // Named user declarations: emit/reuse one Rust type. A generic instantiation
    // (`declared !== type`) is rendered structurally with a stable hint instead, so its
    // concrete type arguments are preserved and no synthetic naming loop is possible.
    if (this.isUserSymbol(symbol) && !(symbol.flags & ts.SymbolFlags.TypeLiteral)) {
      const declared = this.checker.getDeclaredTypeOfSymbol(symbol)
      if (declared === type) {
        const registered = this.registerNamed(symbol, declared)
        return { rust: registered, nullable }
      }
    }
    if (flags & ts.TypeFlags.Object) {
      const indexInfo = this.checker.getIndexInfoOfType(type, ts.IndexKind.String)
      const properties = this.checker.getPropertiesOfType(type).filter(prop => (prop.flags & ts.SymbolFlags.Method) === 0)
      if (indexInfo !== undefined && properties.length === 0) {
        const rendered = this.renderType(indexInfo.type, `${hint}Value`)
        const inner = rendered.nullable ? `Option<${rendered.rust}>` : rendered.rust
        return { rust: `std::collections::BTreeMap<String, ${inner}>`, nullable }
      }
      const callSignatures = this.checker.getSignaturesOfType(type, ts.SignatureKind.Call)
      if (callSignatures.length > 0 && properties.length === 0) {
        this.fallback(hint, 'function type')
        return { rust: VALUE, nullable }
      }
      if (properties.length > 0 || this.isUserSymbol(symbol)) {
        const registered = this.registerAnonymous(type, hint)
        return { rust: registered, nullable }
      }
      if (indexInfo !== undefined) {
        const rendered = this.renderType(indexInfo.type, `${hint}Value`)
        const inner = rendered.nullable ? `Option<${rendered.rust}>` : rendered.rust
        return { rust: `std::collections::BTreeMap<String, ${inner}>`, nullable }
      }
      this.fallback(hint, 'empty/unsupported object type')
      return { rust: VALUE, nullable }
    }
    this.fallback(hint, 'unclassified type')
    return { rust: VALUE, nullable }
  }

  private renderUnion(parts: readonly ts.Type[], hint: string, nullable: boolean, forcedName?: string): Rendered {
    if (parts.every(part => (part.flags & ts.TypeFlags.StringLiteral) !== 0)) {
      const values = parts.map(part => (part as ts.StringLiteralType).value)
      return { rust: this.registerStringEnum(values, hint, forcedName), nullable }
    }
    for (const tag of ['type', 'kind', 'op', 'status', 'state', 'mode', 'platform'] as const) {
      const variants: { literal: string; type: ts.Type }[] = []
      let ok = true
      for (const part of parts) {
        if ((part.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) === 0 || part.isUnion()) {
          ok = false
          break
        }
        const prop = this.checker.getPropertiesOfType(part).find(candidate => candidate.name === tag)
        if (prop === undefined) {
          ok = false
          break
        }
        const node = prop.valueDeclaration ?? prop.declarations?.[0] ?? this.program.getSourceFiles()[0]
        const propType = node === undefined ? undefined : this.checker.getTypeOfSymbolAtLocation(prop, node)
        if (propType === undefined) {
          ok = false
          break
        }
        // The tag type may be one literal or a union of string literals (one variant per literal).
        const literals: string[] = []
        if ((propType.flags & ts.TypeFlags.StringLiteral) !== 0) {
          literals.push((propType as ts.StringLiteralType).value)
        } else if (propType.isUnion() && propType.types.every(item => (item.flags & ts.TypeFlags.StringLiteral) !== 0)) {
          for (const item of propType.types) literals.push((item as ts.StringLiteralType).value)
        } else {
          ok = false
          break
        }
        for (const literal of literals) variants.push({ literal, type: part })
      }
      if (!ok || variants.length < 2) continue
      const seen = new Set<string>()
      const unique = variants.filter(variant => {
        if (seen.has(variant.literal)) return false
        seen.add(variant.literal)
        return true
      })
      if (unique.length !== variants.length) continue
      const key = `tagged:${hint}:${unique.map(variant => variant.literal).sort().join('|')}`
      const name = forcedName ?? this.allocateName(hint, key)
      const registered = this.register(key, name, this.moduleHint, () => {
        const variantLines: string[] = []
        for (const variant of unique) {
          const variantName = pascalCase(variant.literal)
          const fields = this.renderFields(variant.type, `${name}${variantName}`, {
            skip: tag,
            sourceNode: variant.type.symbol?.declarations?.[0],
            variant: true,
          }).map(line => `    ${line}`)
          if (fields.length === 0) {
            variantLines.push(`    #[serde(rename = ${rustString(variant.literal)})]\n    ${variantName},`)
          } else {
            variantLines.push(`    #[serde(rename = ${rustString(variant.literal)})]\n    ${variantName} {\n${fields.join('\n')}\n    },`)
          }
        }
        return `${DERIVE}\n#[serde(tag = ${rustString(tag)})]\npub enum ${name} {\n${variantLines.join('\n')}\n}`
      })
      return { rust: registered, nullable }
    }
    this.fallback(hint, 'non-discriminated union')
    return { rust: VALUE, nullable }
  }

  private renderFields(
    type: ts.Type,
    parentName: string,
    options: { skip?: string; sourceNode?: ts.Node | undefined; variant?: boolean },
  ): string[] {
    const properties = this.checker.getPropertiesOfType(type)
    const lines: string[] = []
    for (const prop of properties) {
      if (options.skip !== undefined && prop.name === options.skip) continue
      if ((prop.flags & ts.SymbolFlags.Method) !== 0) continue
      if (prop.name.startsWith('__')) continue
      const node = prop.valueDeclaration ?? prop.declarations?.[0] ?? options.sourceNode ?? this.program.getSourceFiles()[0]!
      const propType = this.checker.getTypeOfSymbolAtLocation(prop, node)
      const optional = (prop.flags & ts.SymbolFlags.Optional) !== 0
      const rendered = this.renderType(propType, `${parentName}${pascalCase(prop.name)}`)
      const nullable = optional || rendered.nullable
      const rustType = nullable ? `Option<${rendered.rust}>` : rendered.rust
      const ident = snakeCase(prop.name)
      const attrs: string[] = []
      if (ident !== prop.name) attrs.push(`rename = ${rustString(prop.name)}`)
      if (optional) attrs.push('default', 'skip_serializing_if = "Option::is_none"')
      else if (rendered.nullable) attrs.push('default')
      if (attrs.length > 0) lines.push(`    #[serde(${attrs.join(', ')})]`)
      lines.push(`    ${options.variant === true ? '' : 'pub '}${ident}: ${rustType},`)
    }
    return lines
  }

  private renderTopLevel(type: ts.Type, name: string, origin: string): string {
    const sourceNode = this.program.getSourceFiles()[0]!
    const parts: ts.Type[] = []
    let nullable = false
    if (type.isUnion()) {
      for (const part of type.types) {
        if (part.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) nullable = true
        else parts.push(part)
      }
    } else {
      parts.push(type)
    }
    const single = (innerType: ts.Type): string => {
      if ((innerType.flags & ts.TypeFlags.Object) !== 0 && !this.checker.isArrayType(innerType) && !this.checker.isTupleType(innerType)) {
        const symbol = innerType.aliasSymbol ?? innerType.symbol
        const builtinName = symbol?.name
        const isBuiltinContainer = builtinName !== undefined && ['Map', 'Set', 'WeakMap', 'WeakSet', 'Date', 'RegExp', 'Function', 'Uint8Array', 'Error', 'ArrayBuffer'].includes(builtinName) && !this.isUserSymbol(symbol)
        const indexInfo = this.checker.getIndexInfoOfType(innerType, ts.IndexKind.String)
        const properties = this.checker.getPropertiesOfType(innerType).filter(prop => (prop.flags & ts.SymbolFlags.Method) === 0 && !prop.name.startsWith('__'))
        if (indexInfo !== undefined && properties.length === 0 && !isBuiltinContainer) {
          const rendered = this.renderType(innerType, `${name}Map`)
          return rendered.rust
        }
        if (!isBuiltinContainer && (properties.length > 0 || this.isUserSymbol(symbol))) {
          const fields = this.renderFields(innerType, name, { sourceNode: symbol?.declarations?.[0] ?? sourceNode })
          if (fields.length === 0) return `${DERIVE}\npub struct ${name} {}`
          return `${DERIVE}\npub struct ${name} {\n${fields.join('\n')}\n}`
        }
      }
      const rendered = this.renderType(innerType, name)
      return rendered.nullable ? `Option<${rendered.rust}>` : rendered.rust
    }
    if (parts.length === 0) {
      this.fallback(`${origin} (${name})`, 'only null/undefined')
      return `pub type ${name} = ${VALUE};`
    }
    if (parts.length > 1) {
      const rendered = this.renderUnion(parts, name, nullable, name)
      if (rendered.rust === name) {
        // The union registered its enum/tagged declaration under `Name`; the outer named
        // entry stays empty so exactly one declaration is emitted for this name.
        return ''
      }
      return `pub type ${name} = ${rendered.nullable ? `Option<${rendered.rust}>` : rendered.rust};`
    }
    const inner = parts[0]!
    const body = single(inner)
    if (body.startsWith(DERIVE)) return body
    const alias = nullable ? `Option<${body}>` : body
    return `pub type ${name} = ${alias};`
  }

  private detectCycles(): void {
    const byName = new Map([...this.entries.values()].map(entry => [entry.name, entry]))
    const state = new Map<string, number>()
    const stack: string[] = []
    const visit = (name: string): void => {
      state.set(name, 1)
      stack.push(name)
      const entry = byName.get(name)
      for (const reference of entry?.refs ?? []) {
        if (!byName.has(reference)) continue
        const status = state.get(reference) ?? 0
        if (status === 0) visit(reference)
        else if (status === 1) {
          const start = stack.lastIndexOf(reference)
          for (let index = start; index < stack.length; index++) this.opaque.set(stack[index]!, 'recursive type')
        }
      }
      stack.pop()
      state.set(name, 2)
    }
    for (const name of [...byName.keys()].sort()) {
      if ((state.get(name) ?? 0) === 0) visit(name)
    }
    for (const [name, reason] of this.opaque) {
      const entry = byName.get(name)
      if (entry !== undefined) {
        entry.decl = `/// Opaque: ${reason}; TypeScript type fell back to \`serde_json::Value\`.\npub type ${name} = ${VALUE};`
        entry.refs.clear()
      }
    }
  }

  emitExports(sources: readonly TypeSource[]): { files: Record<string, string>; methodsInfo: { opaque: { name: string; reason: string }[]; names: string[] } } {
    const program = this.program
    // Resolve manifest exports and register each named declaration.
    for (const source of sources) {
      const file = program.getSourceFile(join(this.root, source.module))
      if (file === undefined) throw new Error(`manifest module not in program: ${source.module}`)
      const moduleSymbol = this.checker.getSymbolAtLocation(file)
      if (moduleSymbol === undefined) throw new Error(`module has no symbol: ${source.module}`)
      const exports = new Map(this.checker.getExportsOfModule(moduleSymbol).map(symbol => [symbol.name, symbol]))
      for (const exportName of source.exports) {
        const symbol = exports.get(exportName)
        if (symbol === undefined) throw new Error(`manifest export not found: ${source.module}#${exportName}`)
        const resolved = (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? this.checker.getAliasedSymbol(symbol) : symbol
        this.moduleHint = source.module
        const declared = this.checker.getDeclaredTypeOfSymbol(resolved)
        const previousRefs = this.refs
        this.refs = new Set()
        try {
          this.registerNamed(resolved, declared)
        } finally {
          this.refs = previousRefs
        }
      }
    }
    this.detectCycles()
    const sortedEntries = [...this.entries.values()].sort((a, b) => a.name.localeCompare(b.name))
    const opaqueNames = new Set<string>(this.opaque.keys())
    for (const entry of sortedEntries) {
      if (entry.decl.trim() === `pub type ${entry.name} = ${VALUE};`) {
        const reason = this.fallbacks.find(item => item.startsWith(`${entry.name}: `))?.slice(entry.name.length + 2)
        opaqueNames.add(entry.name)
        if (!this.opaque.has(entry.name)) this.opaque.set(entry.name, reason ?? 'fallback')
      }
    }
    const opaqueList = sortedEntries
      .filter(entry => opaqueNames.has(entry.name))
      .map(entry => ({ name: entry.name, reason: this.opaque.get(entry.name)! }))
    // Chunk declarations into files under the line cap, files into dirs under the entry cap.
    const chunks: string[][] = []
    let current: string[] = []
    let currentLines = 0
    for (const entry of sortedEntries) {
      const declaration = entry.decl.trim()
      if (declaration === '') continue
      const lines = declaration.split('\n').length + 1
      if (lines > MAX_FILE_LINES - 20) throw new Error(`generated declaration ${entry.name} exceeds the file line cap (${lines} lines)`)
      if (current.length > 0 && currentLines + lines > MAX_FILE_LINES) {
        chunks.push(current)
        current = []
        currentLines = 0
      }
      current.push(declaration)
      currentLines += lines
    }
    if (current.length > 0) chunks.push(current)
    const files: Record<string, string> = {}
    const partNames: string[] = []
    const HEADER = '//! Generated protocol types. Do not edit by hand; run `tsx scripts/generate-rust-protocol.ts`.\n\nuse super::*;\n\n'
    for (let index = 0; index < chunks.length; index++) {
      const partName = `part_${String(index).padStart(2, '0')}`
      partNames.push(partName)
      files[`types/${partName}.rs`] = HEADER + chunks[index]!.join('\n\n') + '\n'
    }
    const registryLines: string[] = [
      '//! Generated type-name and opaque-fallback registries.',
      '//! Do not edit by hand; run `tsx scripts/generate-rust-protocol.ts`.',
      '#![allow(dead_code)]',
      '',
      '/// TypeScript types that fell back to `serde_json::Value` (unsupported construct or recursion).',
      'pub static OPAQUE_TYPES: &[(&str, &str)] = &[',
      ...opaqueList.map(item => `    (${rustString(item.name)}, ${rustString(item.reason)}),`),
      '];',
      '',
      '/// Every generated Rust type name, sorted.',
      'pub static GENERATED_TYPE_NAMES: &[&str] = &[',
    ]
    // Several names per line keeps this table far below the 800-line file cap as the
    // manifest grows (the full selection is several hundred type names).
    const namesPerLine = 6
    for (let index = 0; index < sortedEntries.length; index += namesPerLine) {
      const names = sortedEntries.slice(index, index + namesPerLine).map(entry => `${rustString(entry.name)},`)
      registryLines.push(`    ${names.join(' ')}`)
    }
    registryLines.push('];', '')
    files['types/registry.rs'] = registryLines.join('\n')
    const modLines: string[] = [
      '//! Generated Rust wire types for the Phase 1/2/3/4 protocol selection.',
      '//! Do not edit by hand; run `tsx scripts/generate-rust-protocol.ts`.',
      '#![allow(dead_code)]',
      '',
      ...partNames.map(name => `pub mod ${name};`),
      'pub mod registry;',
      '',
      ...partNames.map(name => `pub use ${name}::*;`),
      'pub use registry::*;',
      '',
    ]
    files['types/mod.rs'] = modLines.join('\n')
    return {
      files,
      methodsInfo: { opaque: opaqueList, names: sortedEntries.map(entry => entry.name) },
    }
  }

  rustTypeForSymbol(typeSymbol: string): string {
    const hashIndex = typeSymbol.lastIndexOf('#')
    if (hashIndex < 0) return VALUE
    const name = typeSymbol.slice(hashIndex + 1)
    if (name.includes('/') || name.includes(':')) return VALUE
    const pascal = pascalCase(name)
    return this.usableNames.has(pascal) ? pascal : VALUE
  }

  usableNames = new Set<string>()

  typeNames(): string[] {
    return [...this.entries.values()].map(entry => entry.name).sort()
  }
}

async function main(): Promise<void> {
  const { root, check } = parseArgs()
  const crateDir = join(root, 'apps/desktop-rune/crates/dsh-protocol')
  const manifestPath = join(crateDir, 'rust-protocol.manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest
  if (manifest.version !== 2) throw new Error(`unsupported manifest version ${String(manifest.version)}`)

  // --- Remote descriptors from the Typert host FaceModel -------------------------------
  const analyzer = new WorkspaceAnalyzer({ root, faces: ['host'], checkDiagnostics: false } as never)
  const workspace = analyzer.analyze()
  const host = workspace.faces.find(face => face.face === 'host')
  if (host === undefined) throw new Error('Typert analysis produced no host face')
  const wanted = new Set(manifest.namespaces)
  const methods: {
    namespace: string; method: string; mode: string; args: { wire: string; lookup: string | null }[];
    cancellable: boolean; uplink: boolean; result: string
  }[] = []
  for (const pkg of host.packages) {
    for (const invocation of pkg.invocations) {
      if (!wanted.has(invocation.namespace)) continue
      methods.push({
        namespace: invocation.namespace,
        method: invocation.method,
        mode: invocation.mode === 'stream' ? 'stream' : 'unary',
        args: invocation.parameters.map(param => ({ wire: param.wire, lookup: param.lookup ?? null })),
        cancellable: Boolean(invocation.cancellation),
        uplink: Boolean(invocation.uplink),
        result: invocation.result.typeSymbol,
      })
    }
  }
  methods.sort((a, b) => a.namespace.localeCompare(b.namespace) || a.method.localeCompare(b.method))
  if (methods.length === 0) throw new Error('no Remote methods matched the manifest namespaces')

  // --- Wire types from the TypeScript type checker ---------------------------------------
  const configPath = join(root, 'tsconfig.host.json')
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: diagnostic => {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '))
    },
  })
  if (parsed === undefined) throw new Error('failed to parse tsconfig.host.json')
  const moduleFiles = manifest.typeSources.map(source => join(root, source.module))
  const program = ts.createProgram({
    rootNames: moduleFiles,
    options: {
      ...parsed.options,
      noEmit: true,
      skipLibCheck: true,
      incremental: false,
      composite: false,
      declaration: false,
      declarationMap: false,
      sourceMap: false,
    },
  })
  const checker = program.getTypeChecker()
  const emitter = new TypeEmitter(root, program, checker)
  const { files: typeFiles, methodsInfo } = emitter.emitExports(manifest.typeSources)
  emitter.usableNames = new Set(methodsInfo.names)

  const files: Record<string, string> = { ...typeFiles }

  // --- methods.rs ------------------------------------------------------------------------
  const methodLines: string[] = [
    '//! Generated Remote method descriptors from the Typert host FaceModel.',
    '//! Do not edit by hand; run `tsx scripts/generate-rust-protocol.ts`.',
    '#![allow(dead_code)]',
    '',
    '/// One named wire argument (or lookup identity) of a Remote method.',
    '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
    'pub struct GeneratedArg {',
    '    /// Wire argument name in the named `args` object.',
    "    pub wire: &'static str,",
    '    /// Lookup identity name (`agent`, `session`, ...) when the parameter is resolved on the Host.',
    "    pub lookup: Option<&'static str>,",
    '}',
    '',
    '/// One generated Remote method descriptor.',
    '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
    'pub struct GeneratedMethod {',
    '    /// Remote namespace.',
    "    pub namespace: &'static str,",
    '    /// Method name.',
    "    pub method: &'static str,",
    '    /// `"unary"` or `"stream"`.',
    "    pub mode: &'static str,",
    '    /// Named wire arguments.',
    "    pub args: &'static [GeneratedArg],",
    '    /// Whether the method accepts a cancellation signal.',
    '    pub cancellable: bool,',
    '    /// Whether the stream method reads a Client-to-Host uplink.',
    '    pub uplink: bool,',
    '    /// Source TypeScript boundary symbol (`@package/subpath#Name` or inline `:result`).',
    "    pub result_type: &'static str,",
    '    /// Generated Rust result type name, or `serde_json::Value` for inline/opaque results.',
    "    pub rust_result_type: &'static str,",
    '}',
    '',
    'impl GeneratedMethod {',
    '    /// Endpoint `"<namespace>/<method>"`.',
    '    pub fn endpoint(&self) -> String {',
    '        format!("{}/{}", self.namespace, self.method)',
    '    }',
    '}',
    '',
    '/// Every descriptor selected by the protocol manifest, sorted by namespace then method.',
    'pub static METHODS: &[GeneratedMethod] = &[',
  ]
  for (const method of methods) {
    const args = method.args.map(arg => {
      const lookup = arg.lookup === null ? 'None' : `Some(${rustString(arg.lookup)})`
      return `GeneratedArg { wire: ${rustString(arg.wire)}, lookup: ${lookup} }`
    })
    const rustResult = emitter.rustTypeForSymbol(method.result)
    // One descriptor per line keeps methods.rs well under the 800-line cap as the manifest grows.
    methodLines.push(
      `    GeneratedMethod { namespace: ${rustString(method.namespace)}, method: ${rustString(method.method)}, mode: ${rustString(method.mode)}, args: &[${args.join(', ')}], cancellable: ${method.cancellable}, uplink: ${method.uplink}, result_type: ${rustString(method.result)}, rust_result_type: ${rustString(rustResult)} },`,
    )
  }
  methodLines.push('];', '')
  methodLines.push("/// Look up one generated method by endpoint (`\"<namespace>/<method>\"`).")
  methodLines.push('pub fn find(endpoint: &str) -> Option<&\'static GeneratedMethod> {')
  methodLines.push('    METHODS.iter().find(|method| method.endpoint() == endpoint)')
  methodLines.push('}')
  methodLines.push('')
  files['methods.rs'] = methodLines.join('\n')
  files['mod.rs'] = [
    '//! Generated Rust protocol artifacts (Phase 1/2 selection).',
    '//! Do not edit by hand; run `tsx scripts/generate-rust-protocol.ts`.',
    '#![allow(dead_code)]',
    '',
    'pub mod methods;',
    'pub mod types;',
    '',
  ].join('\n')

  // --- Order + write or check ------------------------------------------------------------
  const outputRel = manifest.output // repository-relative
  const outputDir = join(root, outputRel)
  const expectedFiles = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)))
  const manifestLines = [
    '# Generated by scripts/generate-rust-protocol.ts. Paths are relative to crates/dsh-protocol.',
    '# Do not edit by hand; run `pnpm run gen-rust-protocol` and commit the result.',
    ...Object.keys(expectedFiles).map(rel => `${sha256(expectedFiles[rel]!)}  src/generated/${rel}`),
    '',
  ].join('\n')

  if (check) {
    const problems: string[] = []
    const existing: string[] = []
    const walk = (dir: string, rel = ''): void => {
      if (!existsSync(dir)) return
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
        if (entry.isDirectory()) walk(join(dir, entry.name), childRel)
        else existing.push(childRel)
      }
    }
    walk(outputDir)
    const expectedNames = Object.keys(expectedFiles)
    for (const rel of expectedNames) {
      const path = join(outputDir, rel)
      if (!existsSync(path)) problems.push(`missing ${rel}`)
      else if (readFileSync(path, 'utf8') !== expectedFiles[rel]!) problems.push(`stale ${rel}`)
    }
    for (const rel of existing) {
      if (!(rel in expectedFiles)) problems.push(`unexpected ${rel}`)
    }
    const manifestOnDisk = existsSync(join(root, manifest.contractManifest)) ? readFileSync(join(root, manifest.contractManifest), 'utf8') : ''
    if (manifestOnDisk !== manifestLines) problems.push('contract-manifest.sha256 is stale')
    if (problems.length > 0) {
      console.error('rust-protocol: drift detected — run `pnpm run gen-rust-protocol`')
      for (const problem of problems) console.error(`  - ${problem}`)
      process.exit(1)
    }
    console.log(`rust-protocol: up to date (${expectedNames.length} files, ${methods.length} methods, ${methodsInfo.names.length} types)`)
    return
  }

  if (existsSync(outputDir)) rmSync(outputDir, { recursive: true, force: true })
  mkdirSync(join(outputDir, 'types'), { recursive: true })
  for (const [rel, content] of Object.entries(expectedFiles)) {
    const target = join(outputDir, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  writeFileSync(join(root, manifest.contractManifest), manifestLines)
  console.log(
    `rust-protocol: generated ${Object.keys(expectedFiles).length} files (${methods.length} methods, ${methodsInfo.names.length} types, ${methodsInfo.opaque.length} opaque)`,
  )
  if (methodsInfo.opaque.length > 0) {
    console.log('opaque types:', methodsInfo.opaque.map(item => `${item.name} (${item.reason})`).join(', '))
  }
}

await main()
