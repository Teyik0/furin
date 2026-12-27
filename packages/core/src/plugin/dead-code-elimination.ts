import type MagicString from "magic-string";
import type {
  ClassDeclaration,
  ExportSpecifier,
  ImportDeclaration,
  Node,
  Program,
  ProgramStatement,
  TSAsExpression,
  TSSatisfiesExpression,
  TSTypeAssertion,
  VariableDeclarator,
} from "yuku-parser";
import { unwrapTSExpression } from "../server/lang-detect.ts";
import { isNode } from "../shared/utils/ast-walk.ts";
import { hasShadowingDeclaration } from "./binding-scope.ts";
import {
  type EditedModule,
  isRemoved,
  type ModuleTransform,
  removeRange,
  replaceRange,
  type SourceRange,
} from "./module-transform.ts";

const TYPE_SCOPE_NODES = new Set([
  "TSTypeAnnotation",
  "TSTypeParameterDeclaration",
  "TSTypeParameterInstantiation",
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSTypePredicate",
  "TSClassImplements",
  "TSExpressionWithTypeArguments",
]);
const TYPE_ASSERTION_NODES = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);
const WALK_SKIPPED_KEYS = new Set(["type", "start", "end"]);

/** A top-level statement, or one item of a top-level variable declaration or export list. */
interface ModuleUnit {
  /** Binding an export list item or `export default name` only names; null for other units. */
  alias: string | null;
  exported: boolean;
  /** The list a declarator or export list item belongs to; null for other statements. */
  list: { items: SourceRange[]; statement: SourceRange } | null;
  /** Bindings the unit declares and DCE may remove. */
  names: string[];
  node: ProgramStatement | VariableDeclarator | ExportSpecifier;
  references: Set<string>;
}

interface ModuleReferences {
  /** Every top-level binding name used outside import declarations. */
  names: Set<string>;
  units: ModuleUnit[];
}

/** What happens to the bindings only the stripped code used. */
export interface OrphanPolicy {
  /**
   * An effectful initializer: `drop` when the stripped code was its only
   * consumer (a browser bundle must not run server setup), `keep` when the
   * module must still initialize as written (build discovery evaluates it for
   * its route metadata).
   */
  effects: "drop" | "keep";
  /**
   * An exported binding: `drop` in the browser module of a route, whose exports
   * all ship because it is loaded dynamically. A browser module importing one
   * fails the build instead of receiving server code.
   */
  exports: "drop" | "keep";
}

/**
 * One module being pruned: `program` is the AST of `source.original`, and
 * every edit already applied to `source` that dropped code is in `removed`.
 */
interface DeadCodeState {
  /** References of the module before the transform stripped anything. */
  before: ModuleReferences;
  orphans: OrphanPolicy;
  program: Program;
  removed: SourceRange[];
  /** Names referenced by code the transform inserted into `source`. */
  retained: ReadonlySet<string>;
  source: MagicString;
}

function isTypeAssertion(
  node: Node
): node is TSAsExpression | TSSatisfiesExpression | TSTypeAssertion {
  return TYPE_ASSERTION_NODES.has(node.type);
}

/** Identifiers a pattern declares are not reads; its default values are. */
function excludeBindingIdentifiers(node: Node | null, excluded: Set<Node>): void {
  if (!node) {
    return;
  }
  if (node.type === "Identifier") {
    excluded.add(node);
  } else if (node.type === "AssignmentPattern") {
    excludeBindingIdentifiers(node.left, excluded);
  } else if (node.type === "RestElement") {
    excludeBindingIdentifiers(node.argument, excluded);
  } else if (node.type === "ArrayPattern") {
    for (const element of node.elements) {
      excludeBindingIdentifiers(element, excluded);
    }
  } else if (node.type === "ObjectPattern") {
    for (const property of node.properties) {
      excludeBindingIdentifiers(property.type === "Property" ? property.value : property, excluded);
    }
  }
}

function excludeDeclaredIdentifiers(node: Node, excluded: Set<Node>): void {
  if (node.type === "VariableDeclarator") {
    excludeBindingIdentifiers(node.id, excluded);
  } else if (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  ) {
    excludeBindingIdentifiers(node.id, excluded);
    for (const parameter of node.params) {
      excludeBindingIdentifiers(parameter, excluded);
    }
  } else if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
    excludeBindingIdentifiers(node.id, excluded);
  } else if (node.type === "CatchClause") {
    excludeBindingIdentifiers(node.param, excluded);
  } else if (node.type === "ExportSpecifier") {
    excluded.add(node.exported);
  }
}

/** What one reference walk reads and fills. */
interface ReferenceWalk {
  /** Scopes between the walk root and the current node. */
  ancestors: Node[];
  excluded: Set<Node>;
  /** Top-level bindings: the only names DCE removes, so the only ones recorded. */
  moduleNames: ReadonlySet<string>;
  references: Set<string>;
  removed: readonly SourceRange[];
}

function collectReferences(value: unknown, walk: ReferenceWalk): void {
  if (!value || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectReferences(item, walk);
    }
    return;
  }
  const { ancestors, excluded, references } = walk;
  if (
    !isNode(value) ||
    excluded.has(value) ||
    TYPE_SCOPE_NODES.has(value.type) ||
    isRemoved(value, walk.removed)
  ) {
    return;
  }
  const node = value;
  if (node.type === "Property" && !node.computed) {
    excluded.add(node.key);
  }
  if (node.type === "MemberExpression" && !node.computed) {
    excluded.add(node.property);
  }
  if (node.type === "JSXAttribute") {
    excluded.add(node.name);
  }
  if (node.type === "JSXMemberExpression") {
    excluded.add(node.property);
  }
  if (isTypeAssertion(node)) {
    excluded.add(node.typeAnnotation);
  }
  excludeDeclaredIdentifiers(node, excluded);
  // A local declaration shadowing a module binding is not a reference to it.
  if (
    (node.type === "Identifier" || node.type === "JSXIdentifier") &&
    walk.moduleNames.has(node.name) &&
    !references.has(node.name) &&
    !hasShadowingDeclaration(node.name, ancestors)
  ) {
    references.add(node.name);
  }
  ancestors.push(node);
  for (const [key, child] of Object.entries(node)) {
    if (!WALK_SKIPPED_KEYS.has(key)) {
      collectReferences(child, walk);
    }
  }
  ancestors.pop();
}

function moduleBindingNames(program: Program): Set<string> {
  const names = new Set<string>();
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers) {
        names.add(specifier.local.name);
      }
    }
  }
  for (const unit of moduleUnits(program)) {
    for (const name of unit.names) {
      names.add(name);
    }
  }
  return names;
}

function referencesOf(
  node: Node,
  removed: readonly SourceRange[],
  moduleNames: ReadonlySet<string>
): Set<string> {
  const references = new Set<string>();
  collectReferences(node, { ancestors: [], excluded: new Set(), moduleNames, references, removed });
  return references;
}

/**
 * Top-level bindings of `program` a node references outside `removed`,
 * excluding property keys, types and locally shadowed names.
 */
export function referencedNames(
  program: Program,
  node: Node,
  removed: readonly SourceRange[]
): Set<string> {
  return referencesOf(node, removed, moduleBindingNames(program));
}

function collectPatternNames(node: Node | null, names: string[]): void {
  if (!node) {
    return;
  }
  if (node.type === "Identifier") {
    names.push(node.name);
  } else if (node.type === "AssignmentPattern") {
    collectPatternNames(node.left, names);
  } else if (node.type === "RestElement") {
    collectPatternNames(node.argument, names);
  } else if (node.type === "ArrayPattern") {
    for (const element of node.elements) {
      collectPatternNames(element, names);
    }
  } else if (node.type === "ObjectPattern") {
    for (const property of node.properties) {
      collectPatternNames(property.type === "Property" ? property.value : property, names);
    }
  }
}

type ModuleUnitShape = Omit<ModuleUnit, "references">;

function statementUnits(statement: ProgramStatement): ModuleUnitShape[] {
  if (statement.type === "ImportDeclaration") {
    return [];
  }
  const exported =
    statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration";
  const declaration = exported ? statement.declaration : statement;
  if (declaration?.type === "VariableDeclaration") {
    const list = { items: declaration.declarations, statement };
    return declaration.declarations.map((node) => {
      const names: string[] = [];
      collectPatternNames(node.id, names);
      return { alias: null, exported, list, names, node };
    });
  }
  if (statement.type === "ExportNamedDeclaration" && !declaration && !statement.source) {
    const list = { items: statement.specifiers, statement };
    return statement.specifiers.map((node) => ({
      alias: node.local.type === "Identifier" ? node.local.name : null,
      exported,
      list,
      names: [],
      node,
    }));
  }
  const id =
    declaration?.type === "FunctionDeclaration" || declaration?.type === "ClassDeclaration"
      ? declaration.id
      : null;
  return [
    {
      alias: declaration?.type === "Identifier" ? declaration.name : null,
      exported,
      list: null,
      names: id ? [id.name] : [],
      node: statement,
    },
  ];
}

function moduleUnits(program: Program): ModuleUnitShape[] {
  return program.body.flatMap(statementUnits);
}

function collectModuleReferences(
  program: Program,
  removed: readonly SourceRange[]
): ModuleReferences {
  const names = new Set<string>();
  const moduleNames = moduleBindingNames(program);
  const units = moduleUnits(program).map((unit) => {
    const references = referencesOf(unit.node, removed, moduleNames);
    for (const name of references) {
      names.add(name);
    }
    return { ...unit, references };
  });
  return { names, units };
}

/** Units `names` lead to, directly or through the units they reference. */
function reachableUnits(references: ModuleReferences, names: Iterable<string>): Set<Node> {
  // `var` may declare a name again: each declaration may hold its value.
  const owners = Map.groupBy(
    references.units.flatMap((unit) => unit.names.map((name) => ({ name, unit }))),
    ({ name }) => name
  );
  const reached = new Set<Node>();
  const pending = [...names];
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    for (const { unit } of owners.get(name) ?? []) {
      if (!reached.has(unit.node)) {
        reached.add(unit.node);
        pending.push(...unit.references);
      }
    }
  }
  return reached;
}

function isSideEffectFree(value: Node | null): boolean {
  if (!value) {
    return true;
  }
  const node = unwrapTSExpression(value);
  switch (node.type) {
    case "ArrowFunctionExpression":
    case "FunctionExpression":
    case "Identifier":
    case "Literal":
      return true;
    case "TemplateLiteral":
      return node.expressions.every(isSideEffectFree);
    case "ArrayExpression":
      return node.elements.every(
        (element) =>
          element === null || (element.type !== "SpreadElement" && isSideEffectFree(element))
      );
    case "ObjectExpression":
      return node.properties.every(
        (property) =>
          property.type === "Property" &&
          (!property.computed || isSideEffectFree(property.key)) &&
          isSideEffectFree(property.value)
      );
    default:
      return false;
  }
}

function isPatternSideEffectFree(node: Node | null): boolean {
  if (!node) {
    return true;
  }
  switch (node.type) {
    case "AssignmentPattern":
      return isPatternSideEffectFree(node.left) && isSideEffectFree(node.right);
    case "RestElement":
      return isPatternSideEffectFree(node.argument);
    case "ArrayPattern":
      return node.elements.every(isPatternSideEffectFree);
    case "ObjectPattern":
      return node.properties.every((property) =>
        property.type === "Property"
          ? (!property.computed || isSideEffectFree(property.key)) &&
            isPatternSideEffectFree(property.value)
          : isPatternSideEffectFree(property)
      );
    default:
      return true;
  }
}

/** Declaring the class runs no code: no decorators, static blocks or effectful static values. */
function isClassSideEffectFree(node: ClassDeclaration): boolean {
  return (
    node.decorators.length === 0 &&
    isSideEffectFree(node.superClass) &&
    node.body.body.every(
      (member) =>
        member.type === "TSIndexSignature" ||
        (member.type !== "StaticBlock" &&
          member.decorators.length === 0 &&
          (!member.computed || isSideEffectFree(member.key)) &&
          !(
            member.type === "PropertyDefinition" &&
            member.static &&
            !isSideEffectFree(member.value)
          ))
    )
  );
}

/** Whether a unit the stripped code led to can go once nothing else leads to it. */
function isRemovable(unit: ModuleUnit, state: DeadCodeState): boolean {
  const { node } = unit;
  if (unit.exported) {
    // An edited export is the route itself, or an isomorphic function reduced
    // to its client side.
    return (
      state.orphans.exports === "drop" &&
      !state.removed.some((range) => node.start <= range.start && range.end <= node.end)
    );
  }
  if (state.orphans.effects === "drop") {
    return true;
  }
  if (node.type === "VariableDeclarator") {
    return isPatternSideEffectFree(node.id) && isSideEffectFree(node.init);
  }
  return node.type !== "ClassDeclaration" || isClassSideEffectFree(node);
}

/** Removes one item of a comma-separated list, or `whole` once it is the last one left. */
export function removeListItem(
  module: EditedModule,
  items: readonly SourceRange[],
  item: SourceRange,
  whole: SourceRange
): void {
  const remaining = items.filter((other) => other === item || !isRemoved(other, module.removed));
  const index = remaining.indexOf(item);
  const next = remaining[index + 1];
  const previous = remaining[index - 1];
  if (next) {
    removeRange(module, item.start, next.start);
  } else if (previous) {
    removeRange(module, previous.end, item.end);
  } else {
    removeRange(module, whole.start, whole.end);
  }
}

/**
 * Removes the top-level bindings only the stripped code led to: a stripped
 * `.loader(loadData)` must not leave `loadData`, the helpers it calls and their
 * server imports behind. A binding nothing used before the transform stays: the
 * user may rely on its initialization.
 */
function pruneDeadBindings(state: DeadCodeState): void {
  const after = collectModuleReferences(state.program, state.removed);
  const stripped = state.before.units.flatMap((unit, index) => [
    ...unit.references.difference(after.units[index]?.references ?? new Set()),
  ]);
  const orphaned = reachableUnits(state.before, stripped);
  const removable = new Set(
    after.units
      .filter((unit) => orphaned.has(unit.node) && isRemovable(unit, state))
      .map((unit) => unit.node)
  );
  const isAlias = (unit: ModuleUnit) => state.orphans.exports === "drop" && unit.alias !== null;
  const live = reachableUnits(after, [
    ...state.retained,
    ...after.units
      .filter((unit) => !(removable.has(unit.node) || isAlias(unit)))
      .flatMap((unit) => [...unit.references]),
  ]);
  const dead = after.units.filter((unit) => removable.has(unit.node) && !live.has(unit.node));
  const deadNames = new Set(dead.flatMap((unit) => unit.names));
  for (const unit of after.units) {
    const isDead =
      dead.includes(unit) || (isAlias(unit) && unit.alias !== null && deadNames.has(unit.alias));
    if (!isDead || isRemoved(unit.node, state.removed)) {
      continue;
    }
    if (unit.list) {
      removeListItem(state, unit.list.items, unit.node, unit.list.statement);
    } else {
      removeRange(state, unit.node.start, unit.node.end);
    }
  }
}

function preserveImportSideEffect(module: EditedModule, declaration: ImportDeclaration): void {
  replaceRange(
    module,
    declaration.start,
    declaration.end,
    `import ${module.source.slice(declaration.source.start, declaration.source.end)};`
  );
}

function removeUnusedSpecifiers(
  module: EditedModule,
  declaration: ImportDeclaration,
  references: ReadonlySet<string>
): void {
  const isUsed = (specifier: ImportDeclaration["specifiers"][number]) =>
    references.has(specifier.local.name);
  const [first, ...rest] = declaration.specifiers;
  const defaultImport = first?.type === "ImportDefaultSpecifier" ? first : null;
  const others = defaultImport ? rest : declaration.specifiers;
  const kept = others.find(isUsed);
  if (!kept) {
    // Only the default import is left: `import Label, { a } from` or `import Label, * as a from`.
    if (defaultImport) {
      replaceRange(module, defaultImport.end, declaration.source.start, " from ");
    }
    return;
  }
  if (defaultImport && !isUsed(defaultImport)) {
    const opening = kept.type === "ImportSpecifier" ? "{ " : "";
    replaceRange(module, defaultImport.start, kept.start, opening);
  }
  for (const specifier of others) {
    if (!(isUsed(specifier) || isRemoved(specifier, module.removed))) {
      removeListItem(module, others, specifier, declaration);
    }
  }
}

/** Drops import specifiers no remaining code references. */
function pruneDeadImports(state: DeadCodeState): void {
  const references = collectModuleReferences(state.program, state.removed).names.union(
    state.retained
  );
  const { body } = state.program;
  for (let index = body.length - 1; index >= 0; index -= 1) {
    const statement = body[index];
    if (statement?.type !== "ImportDeclaration" || isRemoved(statement, state.removed)) {
      continue;
    }
    const declaration = statement;
    if (declaration.specifiers.length === 0) {
      continue;
    }

    const usedCount = declaration.specifiers.filter((specifier) =>
      references.has(specifier.local.name)
    ).length;
    if (usedCount === 0) {
      const typeOnly =
        declaration.importKind === "type" ||
        declaration.specifiers.every(
          (specifier) => specifier.type === "ImportSpecifier" && specifier.importKind === "type"
        );
      const wasUsedBeforeTransform = declaration.specifiers.some((specifier) =>
        state.before.names.has(specifier.local.name)
      );
      if (typeOnly || wasUsedBeforeTransform) {
        removeRange(state, declaration.start, declaration.end);
      } else {
        preserveImportSideEffect(state, declaration);
      }
    } else if (usedCount < declaration.specifiers.length) {
      removeUnusedSpecifiers(state, declaration, references);
    }
  }
}

/** Prunes the imports the module's edits orphaned; top-level bindings are left untouched. */
export function pruneOrphanedImports(module: ModuleTransform): void {
  pruneDeadImports({
    before: collectModuleReferences(module.program, []),
    orphans: { effects: "keep", exports: "keep" },
    program: module.program,
    removed: module.removed,
    retained: new Set(),
    source: module.source,
  });
}

/**
 * Prunes the top-level bindings, then the imports, the module's edits
 * orphaned. `retained` names are referenced by code the transform inserted.
 */
export function pruneOrphanedCode(
  module: ModuleTransform,
  retained: ReadonlySet<string>,
  orphans: OrphanPolicy
): void {
  const state: DeadCodeState = {
    before: collectModuleReferences(module.program, []),
    orphans,
    program: module.program,
    removed: module.removed,
    retained,
    source: module.source,
  };
  pruneDeadBindings(state);
  pruneDeadImports(state);
}
