import type MagicString from "magic-string";
import type {
  ClassDeclaration,
  ImportDeclaration,
  Node,
  Program,
  ProgramStatement,
  TSAsExpression,
  TSSatisfiesExpression,
  TSTypeAssertion,
  VariableDeclaration,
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

/** A top-level statement, or one declarator of a top-level variable declaration. */
interface ModuleUnit {
  /** Variable declaration owning a declarator unit; null for other statements. */
  declaration: VariableDeclaration | null;
  exported: boolean;
  /** Bindings the unit declares and DCE may remove. */
  names: string[];
  node: ProgramStatement | VariableDeclarator;
  references: Set<string>;
}

interface ModuleReferences {
  /** Every top-level binding name used outside import declarations. */
  names: Set<string>;
  units: ModuleUnit[];
}

/**
 * One module being pruned: `program` is the AST of `source.original`, and
 * every edit already applied to `source` that dropped code is in `removed`.
 */
/**
 * What happens to the initializer of a binding the transform orphaned:
 * `drop` when the stripped code was its only consumer (a browser bundle must
 * not run server setup), `keep` when the module must still initialize as
 * written (build discovery evaluates it for its route metadata).
 */
export type OrphanedEffects = "drop" | "keep";

interface DeadCodeState {
  /** References of the module before the transform stripped anything. */
  before: ModuleReferences;
  orphanedEffects: OrphanedEffects;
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

function moduleUnits(program: Program): Omit<ModuleUnit, "references">[] {
  const units: Omit<ModuleUnit, "references">[] = [];
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      continue;
    }
    const exported =
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration";
    const declaration = exported ? statement.declaration : statement;
    if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations) {
        const names: string[] = [];
        collectPatternNames(declarator.id, names);
        units.push({ declaration, exported, names, node: declarator });
      }
      continue;
    }
    const id =
      declaration?.type === "FunctionDeclaration" || declaration?.type === "ClassDeclaration"
        ? declaration.id
        : null;
    units.push({
      declaration: null,
      exported,
      names: id ? [id.name] : [],
      node: statement,
    });
  }
  return units;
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

function referencedOutsideDeclaration(references: ModuleReferences, name: string): boolean {
  return references.units.some((unit) => !unit.names.includes(name) && unit.references.has(name));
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

function isDeadBinding(unit: ModuleUnit, after: ModuleReferences, state: DeadCodeState): boolean {
  if (
    unit.exported ||
    unit.names.length === 0 ||
    unit.names.some((name) => state.retained.has(name) || referencedOutsideDeclaration(after, name))
  ) {
    return false;
  }
  // A binding unused before the transform is kept: the user may rely on its
  // initialization. Only bindings the transform orphaned are candidates.
  if (!unit.names.some((name) => referencedOutsideDeclaration(state.before, name))) {
    return false;
  }
  // Dropping effects too is babel-dead-code-elimination's rule.
  if (state.orphanedEffects === "drop") {
    return true;
  }
  const { node } = unit;
  if (node.type === "VariableDeclarator") {
    return isPatternSideEffectFree(node.id) && isSideEffectFree(node.init);
  }
  const declaration = node.type === "ClassDeclaration" ? node : null;
  return declaration === null || isClassSideEffectFree(declaration);
}

/** Removes one declarator, or its whole declaration once it is the last one left. */
export function removeDeclarator(
  module: EditedModule,
  declaration: VariableDeclaration,
  node: VariableDeclarator
): void {
  const declarators = declaration.declarations.filter(
    (declarator) => declarator === node || !isRemoved(declarator, module.removed)
  );
  if (declarators.length === 1) {
    removeRange(module, declaration.start, declaration.end);
    return;
  }
  const index = declarators.indexOf(node);
  const next = declarators[index + 1];
  if (next) {
    removeRange(module, node.start, next.start);
    return;
  }
  const previous = declarators[index - 1];
  if (previous) {
    removeRange(module, previous.end, node.end);
  }
}

function removeUnit(unit: ModuleUnit, state: DeadCodeState): void {
  const { declaration, node } = unit;
  if (!declaration || node.type !== "VariableDeclarator") {
    removeRange(state, node.start, node.end);
    return;
  }
  removeDeclarator(state, declaration, node);
}

/**
 * Removes top-level bindings the transform orphaned, repeating until no more
 * become unreferenced (babel-dead-code-elimination's approach): a stripped
 * `.loader(loadData)` must not leave `loadData` and its server imports behind.
 */
function pruneDeadBindings(state: DeadCodeState): void {
  for (;;) {
    const after = collectModuleReferences(state.program, state.removed);
    const dead = after.units.filter(
      (unit) => !isRemoved(unit.node, state.removed) && isDeadBinding(unit, after, state)
    );
    if (dead.length === 0) {
      return;
    }
    for (const unit of dead) {
      removeUnit(unit, state);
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
  const code = module.source.original;
  const removedSpecifiers = declaration.specifiers.filter(
    (specifier) => !references.has(specifier.local.name)
  );
  for (const specifier of removedSpecifiers) {
    let removeStart = specifier.start;
    let removeEnd = specifier.end;
    while (removeEnd < code.length && (code[removeEnd] === "," || code[removeEnd] === " ")) {
      removeEnd += 1;
    }
    // react-doctor-disable-next-line react-doctor/js-set-map-lookups
    if (!code.slice(specifier.end, removeEnd).includes(",")) {
      while (removeStart > 0 && (code[removeStart - 1] === " " || code[removeStart - 1] === ",")) {
        removeStart -= 1;
      }
    }
    removeRange(module, removeStart, removeEnd);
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
    orphanedEffects: "keep",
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
  orphanedEffects: OrphanedEffects
): void {
  const state: DeadCodeState = {
    before: collectModuleReferences(module.program, []),
    orphanedEffects,
    program: module.program,
    removed: module.removed,
    retained,
    source: module.source,
  };
  pruneDeadBindings(state);
  pruneDeadImports(state);
}
