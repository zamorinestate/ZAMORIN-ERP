'use strict';

const mongoose = require('mongoose');

const ROLES = [
  'MASTER',
  'OWNER',
  'CAFE_ADMIN',
  'STAFF',
];

const PERMISSION_EFFECTS = [
  'ALLOW',
  'DENY',
];

const PERMISSION_SCOPES = [
  'ORGANISATION',
  'ASSIGNED_CAFES',
  'CAFE',
  'SELF',
  'RECORD',
];

const rolePermissionSchema = new mongoose.Schema(
  {
    permissionRuleId: {
      type: String,
      required: true,
      unique: true,
      immutable: true,
      trim: true,
      uppercase: true,
      match: /^PR-\d{4,}$/,
    },

    organisationId: {
      type: String,
      required: true,
      immutable: true,
      trim: true,
      uppercase: true,
      index: true,
    },

    role: {
      type: String,
      required: true,
      enum: ROLES,
      index: true,
    },

    cafeId: {
      type: String,
      trim: true,
      uppercase: true,
      default: null,
      index: true,
    },

    permissionCode: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      maxlength: 150,
      match: /^[A-Z0-9_:.]+$/,
      index: true,
    },

    module: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      maxlength: 100,
      index: true,
    },

    resource: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      maxlength: 120,
    },

    action: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      maxlength: 80,
    },

    effect: {
      type: String,
      required: true,
      enum: PERMISSION_EFFECTS,
      default: 'DENY',
      index: true,
    },

    scope: {
      type: String,
      required: true,
      enum: PERMISSION_SCOPES,
      default: 'SELF',
      index: true,
    },

    fieldAccess: {
      allowedFields: {
        type: [String],
        default: [],
      },

      deniedFields: {
        type: [String],
        default: [],
      },

      maskedFields: {
        type: [String],
        default: [],
      },
    },

    conditions: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },

    requiresMfa: {
      type: Boolean,
      default: false,
    },

    requiresStepUpAuthentication: {
      type: Boolean,
      default: false,
    },

    requiresReason: {
      type: Boolean,
      default: false,
    },

    requiresAuditEvent: {
      type: Boolean,
      default: true,
    },

    requiresReauthentication: {
      type: Boolean,
      default: false,
    },

    isDelegable: {
      type: Boolean,
      default: false,
    },

    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },

    effectiveFrom: {
      type: Date,
      required: true,
      default: Date.now,
      index: true,
    },

    effectiveTo: {
      type: Date,
      default: null,
      index: true,
    },

    description: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: '',
    },

    policyVersion: {
      type: Number,
      required: true,
      min: 1,
      default: 1,
    },

    createdBy: {
      type: String,
      required: true,
      immutable: true,
      trim: true,
      uppercase: true,
    },

    updatedBy: {
      type: String,
      trim: true,
      uppercase: true,
      default: null,
    },

    archivedAt: {
      type: Date,
      default: null,
    },

    archivedBy: {
      type: String,
      trim: true,
      uppercase: true,
      default: null,
    },

    archiveReason: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: '',
    },
  },
  {
    timestamps: true,
    optimisticConcurrency: true,
    versionKey: 'version',
    collection: 'role_permissions',
  }
);

rolePermissionSchema.index(
  {
    organisationId: 1,
    role: 1,
    cafeId: 1,
    permissionCode: 1,
    isActive: 1,
  },
  {
    name: 'role_cafe_permission_status',
  }
);

rolePermissionSchema.index(
  {
    organisationId: 1,
    role: 1,
    module: 1,
    isActive: 1,
  },
  {
    name: 'role_module_active',
  }
);

rolePermissionSchema.index(
  {
    organisationId: 1,
    permissionCode: 1,
    effect: 1,
    isActive: 1,
  },
  {
    name: 'permission_effect_active',
  }
);

rolePermissionSchema.index(
  {
    organisationId: 1,
    role: 1,
    effectiveFrom: 1,
    effectiveTo: 1,
  },
  {
    name: 'role_effective_period',
  }
);

rolePermissionSchema.pre(
  'validate',
  function normalizePermissionFields() {
    if (this.permissionRuleId) {
      this.permissionRuleId =
        this.permissionRuleId.trim().toUpperCase();
    }

    if (this.organisationId) {
      this.organisationId =
        this.organisationId.trim().toUpperCase();
    }

    if (this.cafeId) {
      this.cafeId = this.cafeId.trim().toUpperCase();
    }

    if (this.permissionCode) {
      this.permissionCode =
        this.permissionCode.trim().toUpperCase();
    }

    if (this.module) {
      this.module = this.module.trim().toUpperCase();
    }

    if (this.resource) {
      this.resource =
        this.resource.trim().toUpperCase();
    }

    if (this.action) {
      this.action = this.action.trim().toUpperCase();
    }

    if (
      this.effectiveTo &&
      this.effectiveFrom &&
      this.effectiveTo <= this.effectiveFrom
    ) {
      this.invalidate(
        'effectiveTo',
        'The permission end date must be after its start date.'
      );
    }

    if (
      this.scope === 'CAFE' &&
      !this.cafeId
    ) {
      this.invalidate(
        'cafeId',
        'A café-scoped permission requires a café ID.'
      );
    }

    if (
      this.role === 'STAFF' &&
      this.scope === 'ORGANISATION'
    ) {
      this.invalidate(
        'scope',
        'Staff cannot receive organisation-wide access.'
      );
    }

    if (
      this.role === 'CAFE_ADMIN' &&
      this.scope === 'ORGANISATION'
    ) {
      this.invalidate(
        'scope',
        'Café Admin cannot receive organisation-wide access.'
      );
    }

    const normalizeFields = (fields) => [
      ...new Set(
        fields
          .filter(Boolean)
          .map((field) => field.trim())
      ),
    ];

    this.fieldAccess.allowedFields =
      normalizeFields(
        this.fieldAccess.allowedFields || []
      );

    this.fieldAccess.deniedFields =
      normalizeFields(
        this.fieldAccess.deniedFields || []
      );

    this.fieldAccess.maskedFields =
      normalizeFields(
        this.fieldAccess.maskedFields || []
      );
  }
);

rolePermissionSchema.methods.isCurrentlyEffective =
  function isCurrentlyEffective(at = new Date()) {
    if (!this.isActive || this.archivedAt) {
      return false;
    }

    if (this.effectiveFrom > at) {
      return false;
    }

    if (
      this.effectiveTo &&
      this.effectiveTo <= at
    ) {
      return false;
    }

    return true;
  };

rolePermissionSchema.methods.appliesToCafe =
  function appliesToCafe(cafeId) {
    if (
      this.scope === 'ORGANISATION' ||
      this.scope === 'SELF' ||
      this.scope === 'ASSIGNED_CAFES'
    ) {
      return true;
    }

    if (!cafeId || !this.cafeId) {
      return false;
    }

    return (
      this.cafeId ===
      cafeId.trim().toUpperCase()
    );
  };

rolePermissionSchema.methods.archive =
  function archive({
    userId,
    reason,
  }) {
    if (!userId || !reason) {
      throw new Error(
        'Archiving a permission requires a user ID and reason.'
      );
    }

    this.isActive = false;
    this.archivedAt = new Date();
    this.archivedBy =
      userId.trim().toUpperCase();
    this.archiveReason = reason.trim();

    return this.save();
  };

// ---------------------------------------------------------------------------
// Read-through cache for RBAC rule lookups.
//
// findEffectiveRules() runs on EVERY authorize() call (923 call sites across
// ~1,489 routes), i.e. it is on the hot path of every authenticated request.
// RolePermission rows are configuration data written only at seed time (no
// runtime mutation endpoints exist), so a short-TTL read-through cache removes
// one DB roundtrip per authorized request. The TTL is a safety net only; set
// RBAC_RULES_CACHE_TTL_MS=0 to disable caching entirely, and node --test
// child processes always run uncached.
//
// NOTE: rules are cached as HYDRATED mongoose documents (not lean) because
// authorize.js calls the instance method rule.isCurrentlyEffective(), which
// .lean() strips. Callers treat rules as strictly read-only; sharing the
// cached instances is therefore safe, and isCurrentlyEffective() still does
// its live effectiveFrom/effectiveTo date check on every call.
// ---------------------------------------------------------------------------
const RBAC_RULES_CACHE_TTL_MS = process.env.NODE_TEST_CONTEXT
  ? 0 // node --test child processes: always hit the DB so seeded rule
      // mutations between cases are never masked by a stale cache
  : Number.parseInt(
      process.env.RBAC_RULES_CACHE_TTL_MS || '10000',
      10
    );
const RBAC_RULES_CACHE_MAX_ENTRIES = 500;
const rbacRulesCache = new Map();

rolePermissionSchema.statics.findEffectiveRules =
  function findEffectiveRules({
    organisationId,
    role,
    cafeId = null,
    permissionCode = null,
    at = new Date(),
  }) {
    const normalizedOrg =
      organisationId.trim().toUpperCase();

    const normalizedCode = permissionCode
      ? permissionCode.trim().toUpperCase()
      : null;

    const normalizedCafe = cafeId
      ? cafeId.trim().toUpperCase()
      : null;

    const cacheKey = [
      normalizedOrg,
      role,
      normalizedCafe || '',
      normalizedCode || '',
    ].join('|');

    const now = Date.now();
    const cached = rbacRulesCache.get(cacheKey);
    if (
      RBAC_RULES_CACHE_TTL_MS > 0 &&
      cached &&
      cached.expiresAt > now
    ) {
      // Re-insert to refresh recency for LRU eviction.
      rbacRulesCache.delete(cacheKey);
      rbacRulesCache.set(cacheKey, cached);
      return Promise.resolve(cached.rules);
    }

    const query = {
      organisationId: normalizedOrg,
      role,
      isActive: true,
      archivedAt: null,
      effectiveFrom: {
        $lte: at,
      },
      $or: [
        {
          effectiveTo: null,
        },
        {
          effectiveTo: {
            $gt: at,
          },
        },
      ],
    };

    if (normalizedCode) {
      query.permissionCode = normalizedCode;
    }

    if (normalizedCafe) {
      query.$and = [
        {
          $or: [
            {
              cafeId: null,
            },
            {
              cafeId: normalizedCafe,
            },
          ],
        },
      ];
    }

    const queryPromise = this.find(query).sort({
      effect: 1,
      createdAt: 1,
    });

    if (RBAC_RULES_CACHE_TTL_MS <= 0) {
      // Caching disabled (tests / RBAC_RULES_CACHE_TTL_MS=0): preserve the
      // original thenable-Query return value exactly.
      return queryPromise;
    }

    return queryPromise.then((rules) => {
      while (
        rbacRulesCache.size >=
        RBAC_RULES_CACHE_MAX_ENTRIES
      ) {
        const oldestKey = rbacRulesCache.keys()
          .next().value;
        rbacRulesCache.delete(oldestKey);
      }
      rbacRulesCache.set(cacheKey, {
        expiresAt:
          Date.now() + RBAC_RULES_CACHE_TTL_MS,
        rules,
      });
      return rules;
    });
  };

const RolePermission =
  mongoose.models.RolePermission ||
  mongoose.model(
    'RolePermission',
    rolePermissionSchema
  );

module.exports = {
  RolePermission,
  ROLES,
  PERMISSION_EFFECTS,
  PERMISSION_SCOPES,
};