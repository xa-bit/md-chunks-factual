# Stage 1B 原子性审计回归报告

- 模型：Qwen3.8-27B（本地，章节分类兜底）（temperature 0 / maxTokens 32768 / jsonMode true）
- 数据来源：Intro Oceanography v1 清单（Intro Oceanography-processed-knowledge.jsonl，提示词版本 knowledge-analysis-v1）

## A. 真实块审计抽样（v1 清单 → Stage 1B）

| 块 | 点 | 预警 | 决策 | 理由 | 拆分子命题 |
|---|---|---|---|---|---|
| 3 | K9 | contrastive_clauses | keep | Ridges/sills and seamounts jointly support one coherent relationship: sub-sea topography influences deep circulation and mixing. | - |
| 3 | K11 | contrastive_clauses | split | The proposition combines the geoid definition, the seamount/trench gravity anomaly mechanism, and the regional calibration used for altimetr | 3 个：见下 |
| 3 | （块合计） | | k11/s3/r0/n0 | | 应用后 19 点（拆分新增 8） |
| 4 | K5 | contrastive_clauses | split | The point combines two independent orbital controls on insolation: eccentricity affects global mean timing, while axial tilt affects seasona | 2 个：见下 |
| 4 | K10 | multiple_semicolon_clauses | split | The point combines the scatterometer measurement principle with separate empirical accuracy findings for ADEOS and QuikScat. | 3 个：见下 |
| 4 | （块合计） | | k7/s6/r1/n0 | | 应用后 22 点（拆分新增 14） |
| 5 | K15 | - | keep | Single greenhouse-effect principle incorporating the trapping mechanism, temperature effect, and important gases. | - |
| 5 | K16 | - | keep | Coherent set of controls and relative influences on net infrared flux. | - |
| 5 | K25 | contrastive_clauses | keep | Single empirical finding about solar-output variability and climate response, including its uncertainty qualification. | - |
| 5 | （块合计） | | k21/s4/r0/n0 | | 应用后 30 点（拆分新增 9） |
| 7 | K7 | contrastive_clauses | split | Combines several independently examinable AVHRR error sources into one proposition. | 3 个：见下 |
| 7 | K11 | contrastive_clauses | keep | Combines two distinct pressure-sensor instruments and their separate performance specifications.（split 证据不足，回退 keep） | - |
| 7 | K17 | - | split | Combines the density-calculation principle with the separate high-accuracy requirement and input constraints. | 2 个：见下 |
| 7 | （块合计） | | k12/s5/r0/n0 | | 应用后 23 点（拆分新增 11） |
| 8 | K1 | - | split | Combines distinct foundational and conservation-law claims. | 2 个：见下 |
| 8 | K5 | - | split | Combines general pseudo-force definition with Coriolis dominance claim. | 2 个：见下 |
| 8 | K6 | multiple_semicolon_clauses | split | Combines spatial-scale coordinate choice with separate f-plane, beta-plane, and spherical-coordinate models. | 4 个：见下 |
| 8 | K7 | multiple_semicolon_clauses | split | Lists multiple independently examinable circulation definitions. | 9 个：见下 |
| 8 | K9 | multiple_semicolon_clauses | split | Combines separate mass, freshwater-flux, salt, and evaporation-estimation claims. | 4 个：见下 |
| 8 | K12 | - | keep | One coherent momentum-equation statement combining Newton's second law with the total derivative and force terms. | - |
| 8 | K15 | contrastive_clauses | split | Combines Boussinesq definition, conditions, incompressibility consequences, and sound limitation. | 4 个：见下 |
| 8 | （块合计） | | k3/s13/r0/n0 | | 应用后 51 点（拆分新增 48） |

### 抽样明细

#### chunk-3 K9 → keep
- 预警：contrastive_clauses
- 原命题：Sub-sea topography strongly influences ocean circulation: ridges separate deep waters into distinct basins and water deeper than a sill cannot move between basins, while seamounts interrupt currents and produce turbulence that leads to vertical mixing.
- 理由：Ridges/sills and seamounts jointly support one coherent relationship: sub-sea topography influences deep circulation and mixing.

#### chunk-3 K11 → split
- 预警：contrastive_clauses
- 原命题：The sea surface approximates the geoid, a level surface of constant gravitational potential perpendicular to gravity; excess sea-floor mass such as a seamount increases local gravity and attracts water, producing a sea-surface bulge typically 1-20 m high over 100-200 km, while mass deficits such as trenches produce depressions. Because the gravity-topography relationship varies with sea-floor strength, age, and sediment thickness, echo-sounder depths are used to determine regional relationships and altimetry interpolates between echo-sounder measurements.
- 理由：The proposition combines the geoid definition, the seamount/trench gravity anomaly mechanism, and the regional calibration used for altimetry.
- 校验问题：multiple_primary_objectives; mixed_principle_and_empirical
- 子命题 1：The sea surface approximates the geoid, a level surface of constant gravitational potential that is everywhere
- 子命题 2：Excess sea-floor mass such as a seamount increases local gravity and attracts water, producing a sea-surface b
- 子命题 3：The correspondence between sea-surface shape and water depth is not exact and depends on sea-floor strength, f

#### chunk-4 K5 → split
- 预警：contrastive_clauses
- 原命题：Earth's orbital eccentricity and 23.45-degree axial tilt control insolation: global mean maximum solar insolation occurs in early January because of eccentricity, while maximum insolation outside the tropics occurs near 21 June in the Northern Hemisphere and near 21 December in the Southern Hemisphere because of axial tilt.
- 理由：The point combines two independent orbital controls on insolation: eccentricity affects global mean timing, while axial tilt affects seasonal high-latitude timing.
- 校验问题：multiple_primary_objectives
- 子命题 1：As a result of the eccentricity of Earth's orbit, maximum solar insolation averaged over the surface of the Ea
- 子命题 2：As a result of the inclination of Earth's axis of rotation, the maximum insolation at any location outside the

#### chunk-4 K10 → split
- 预警：multiple_semicolon_clauses
- 原命题：Scatterometers measure wind speed and direction by radar scatter from centimeter-wavelength waves on the sea surface, whose area, amplitude, and orientation depend on wind; multiple viewing directions allow calculation of the wind vector. The ADEOS scatterometer measured wind speed with accuracy about plus or minus 1.3 m/s and direction with error about plus or minus 17 degrees at 25 km resolution; QuikScat accuracy was about plus or minus 1 m/s.
- 理由：The point combines the scatterometer measurement principle with separate empirical accuracy findings for ADEOS and QuikScat.
- 校验问题：multiple_primary_objectives; mixed_principle_and_empirical
- 子命题 1：Scatterometers measure wind speed and direction by radar scatter from centimeter-wavelength waves on the sea s
- 子命题 2：The ADEOS scatterometer measured wind speed with accuracy about plus or minus 1.3 m/s and direction with error
- 子命题 3：QuikScat wind speed accuracy was about plus or minus 1 m/s.

#### chunk-5 K15 → keep
- 预警：-
- 原命题：Because the atmosphere is mostly transparent to incoming sunlight but somewhat opaque to outgoing infrared radiation, it traps radiation; this greenhouse effect, coupled with atmospheric convection, keeps Earth's surface about 33°C warmer than it would otherwise be, with CO2, water vapor, methane, and ozone as important greenhouse gases.
- 理由：Single greenhouse-effect principle incorporating the trapping mechanism, temperature effect, and important gases.

#### chunk-5 K16 → keep
- 预警：-
- 原命题：Net infrared flux depends on cloud thickness and height, atmospheric water-vapor content, water temperature through the t^4 radiation law, and ice/snow cover; water vapor and clouds influence net infrared loss more than surface temperature, and although pole-to-equator warming raises emitted radiation by about 42%, water vapor can change net emitted radiance by 200%.
- 理由：Coherent set of controls and relative influences on net infrared flux.

#### chunk-5 K25 → keep
- 预警：contrastive_clauses
- 原命题：The solar constant is not perfectly steady; evidence indicates solar output varied by about ±0.2% over centuries, correlated with changes in global mean surface temperature of about ±0.4°C, and the observed climate response is roughly consistent with coupled ocean-atmosphere model calculations, although such correlations are controversial.
- 理由：Single empirical finding about solar-output variability and climate response, including its uncertainty qualification.

#### chunk-7 K7 → split
- 预警：contrastive_clauses
- 原命题：AVHRR sea-surface temperature retrievals are affected by undetected clouds, aerosols, and skin temperature: aerosols absorb infrared radiation and can lower observed temperatures by up to a few degrees Celsius, while the infrared skin layer can differ from water a meter below by several degrees under light winds.
- 理由：Combines several independently examinable AVHRR error sources into one proposition.
- 校验问题：multiple_primary_objectives
- 子命题 1：AVHRR sea-surface temperature retrievals are affected by unresolved or undetected clouds, including thin cloud
- 子命题 2：AVHRR sea-surface temperature retrievals are affected by aerosols, which absorb infrared radiation and can low
- 子命题 3：AVHRR sea-surface temperature retrievals are affected by skin temperature errors because the infrared skin lay

#### chunk-7 K11 → keep
- 预警：contrastive_clauses
- 原命题：High-accuracy pressure measurements can be made by measuring the natural frequency of a vibrating tungsten wire or quartz crystal whose tension or frequency changes with pressure; quartz sensors achieve accuracy ±0.015% and precision ±0.001% of full scale, while vibratron accuracy is about ±0.1% with much higher precision.
- 理由：Combines two distinct pressure-sensor instruments and their separate performance specifications.（split 证据不足，回退 keep）
- 校验问题：multiple_primary_objectives; split_evidence_unsupported

#### chunk-7 K17 → split
- 预警：-
- 原命题：Seawater density is not measured directly but is calculated from temperature, salinity, and pressure using the equation of state; because density changes are very small, water-mass and current studies require density accuracy of 10 parts per million, demanding accurate temperature and salinity definitions and an accurate equation of state.
- 理由：Combines the density-calculation principle with the separate high-accuracy requirement and input constraints.
- 校验问题：multiple_primary_objectives; mixed_principle_and_empirical
- 子命题 1：Seawater density is not measured directly; it is calculated from measurements of temperature, salinity, and pr
- 子命题 2：Because density changes in the ocean are very small, studies of water masses and currents require density with

#### chunk-8 K1 → split
- 预警：-
- 原命题：Oceanographic fluid mechanics is based on Newtonian mechanics modified by understanding of turbulence; conservation of mass, momentum, angular momentum, and energy lead to the governing equations of ocean dynamics.
- 理由：Combines distinct foundational and conservation-law claims.
- 校验问题：multiple_primary_objectives
- 子命题 1：Fluid mechanics used in oceanography is based on Newtonian mechanics modified by evolving understanding of tur
- 子命题 2：Conservation of mass, momentum, angular momentum, and energy lead to particular equations that form basic equa

#### chunk-8 K5 → split
- 预警：-
- 原命题：Pseudo-forces are apparent forces in curvilinear or rotating coordinate systems; Coriolis force is the dominant pseudo-force influencing motion in an Earth-fixed coordinate system.
- 理由：Combines general pseudo-force definition with Coriolis dominance claim.
- 校验问题：multiple_primary_objectives
- 子命题 1：Pseudo-forces are apparent forces that arise from motion in curvilinear or rotating coordinate systems.
- 子命题 2：The Coriolis force is the dominant pseudo-force influencing motion in a coordinate system fixed to the earth.

#### chunk-8 K6 → split
- 预警：multiple_semicolon_clauses
- 原命题：Coordinate approximations are chosen by spatial scale: the f-plane assumes constant Coriolis for regions small compared with Earth radius but larger than tens of kilometers; the beta-plane assumes Coriolis varies linearly with latitude for areas as large as ocean basins; spherical coordinates are used for large and global flows and numerical basin/global calculations.
- 理由：Combines spatial-scale coordinate choice with separate f-plane, beta-plane, and spherical-coordinate models.
- 校验问题：multiple_primary_objectives
- 子命题 1：Coordinate systems are chosen depending on the size of the features to be described or mapped.
- 子命题 2：The f-plane is a Cartesian coordinate system in which the Coriolis force is assumed constant; it is useful for
- 子命题 3：The beta-plane is a Cartesian coordinate system in which the Coriolis force is assumed to vary linearly with l
- 子命题 4：Spherical coordinates are used to describe flows that extend over large distances and in numerical calculation

#### chunk-8 K7 → split
- 预警：multiple_semicolon_clauses
- 原命题：Ocean circulation terms classify currents by depth, forcing, and scale: general circulation is permanent time-averaged flow; abyssal/deep circulation is meridional deep mass circulation driven by mixing; wind-driven circulation is upper-kilometer wind-forced flow; gyres are basin-scale wind-driven cyclonic or anticyclonic currents; boundary currents parallel coasts, with western boundary currents fast and narrow and eastern boundary currents weak; squirts/jets and mesoscale eddies are smaller-scale flows.
- 理由：Lists multiple independently examinable circulation definitions.
- 校验问题：multiple_primary_objectives
- 子命题 1：General circulation is the permanent, time-averaged circulation.
- 子命题 2：Abyssal or deep circulation is the circulation of mass, in the meridional plane, in the deep ocean, driven by 
- 子命题 3：Wind-driven circulation is the circulation in the upper kilometer of the ocean forced by the wind; it can be c
- 子命题 4：Gyres are wind-driven cyclonic or anticyclonic currents with dimensions nearly that of ocean basins.
- 子命题 5：Boundary currents are currents flowing parallel to coasts.
- 子命题 6：Western boundary currents on the western edge of the ocean tend to be fast, narrow jets such as the Gulf Strea
- 子命题 7：Eastern boundary currents are weak, for example the California Current.
- 子命题 8：Squirts or jets are long narrow currents with dimensions of a few hundred kilometers that are nearly perpendic
- 子命题 9：Mesoscale eddies are turbulent or spinning flows on scales of a few hundred kilometers.

#### chunk-8 K9 → split
- 预警：multiple_semicolon_clauses
- 原命题：For a basin box model, conservation of mass with no volume change gives ρ_i V_i = ρ_o V_o; with precipitation P, evaporation E, and river inflow R it gives V_i + R + P = V_o + E; conservation of salt gives ρ_i V_i S_i = ρ_o V_o S_o; assuming ρ_i ≈ ρ_o permits estimation of net evaporation from salinities and outflow volume.
- 理由：Combines separate mass, freshwater-flux, salt, and evaporation-estimation claims.
- 校验问题：multiple_primary_objectives
- 子命题 1：If the volume of the sea does not change, conservation of mass requires ρ_i V_i = ρ_o V_o.
- 子命题 2：With precipitation P, evaporation E, and river inflow R, conservation of mass requires V_i + R + P = V_o + E.
- 子命题 3：Because salt is not deposited or removed from the sea, conservation of salt requires ρ_i V_i S_i = ρ_o V_o S_o
- 子命题 4：Assuming ρ_i ≈ ρ_o allows net evaporation to be calculated from salinities and a rough estimate of outflow vol

#### chunk-8 K12 → keep
- 预警：-
- 原命题：Newton's second law for a fluid parcel, using the total derivative and constant mass, gives the momentum equation Dv/Dt = −(1/ρ)∇p − 2Ω×v + g + F_r, where acceleration equals negative pressure gradient, Coriolis, gravity, and friction terms.
- 理由：One coherent momentum-equation statement combining Newton's second law with the total derivative and force terms.

#### chunk-8 K15 → split
- 预警：contrastive_clauses
- 原命题：The Boussinesq approximation assumes density is constant except where multiplied by g in pressure calculations; it requires velocities and wave phase speeds small compared with sound speed and vertical scales small compared with c^2/g, making ocean flows incompressible and reducing continuity to the incompressible form with β = 0 and Dρ/Dt = 0, but it is not valid for sound.
- 理由：Combines Boussinesq definition, conditions, incompressibility consequences, and sound limitation.
- 校验问题：multiple_primary_objectives
- 子命题 1：The Boussinesq approximation assumes density is constant except when multiplied by g in calculations of pressu
- 子命题 2：The Boussinesq approximation requires velocities and wave phase speeds small compared with sound speed c and v
- 子命题 3：Under the Boussinesq approximation, oceanic flows are incompressible; β = 0 and Dρ/Dt = 0, and the continuity 
- 子命题 4：The Boussinesq approximation is not valid for sound, because sound speed in incompressible flows is infinite a

## B. 经典例子：v1 提取 vs v2 提取 vs v1+审计

### B1 · v1 提示词（knowledge-analysis-v1）（8 点）

- K1 [principle] The basic equations of ocean dynamics are derived from Newtonian mechanics, modified by the evolving understanding of turbulence, and from conservation of mass, momentum, angular momentum, and energy.
- K2 [fact] In physical oceanography only a few forces are important—gravity, friction, and Coriolis—and forces are vectors characterized by magnitude and direction.
- K3 [mechanism] Gravity is the dominant force in ocean dynamics; the weight of ocean water produces pressure, and changes in gravity from the relative motion of the Sun and Moon produce tides, tidal currents, and tidal mixing.
- K4 [mechanism] Buoyancy is a vertical force due to gravity acting on a water parcel that is more or less dense than surrounding water at the same level; cooling surface water increases its density, and gravity acting on the density difference causes the water to sink.
- K5 [mechanism] Horizontal pressure gradients in the ocean are caused by variations in the weight of water in different regions.
- K6 [definition] Friction is the force acting on a body as it moves past another body in contact with it, and wind stress is the friction due to wind blowing across the sea surface.
- K7 [mechanism] Wind stress transfers horizontal momentum from the wind to the sea, creating currents, and wind-induced uneven pressure distribution over waves transfers energy to the waves, causing wave growth.
- K8 [mechanism] Pseudo-forces are apparent forces arising from motion in curvilinear or rotating coordinate systems, and the Coriolis force is the dominant pseudo-force influencing motion in an Earth-fixed coordinate system.

### B2 · v2 提示词（knowledge-analysis-v2，含 Atomicity 区块）（12 点）

- K1 [principle] Fluid mechanics used in oceanography is based on Newtonian mechanics modified by an evolving understanding of turbulence.
- K2 [principle] Conservation of mass, momentum, angular momentum, and energy leads to particular named equations of ocean dynamics.
- K3 [fact] Only a few forces are important in physical oceanography: gravity, friction, and Coriolis.
- K4 [principle] Gravity is the dominant force in ocean dynamics.
- K5 [relationship] The weight of the water in the ocean produces pressure.
- K6 [relationship] Changes in gravity due to the motion of the sun and moon relative to Earth produce tides, tidal currents, and tidal mixing in the ocean interior.
- K7 [mechanism] Buoyancy is the upward or downward force due to gravity acting on a water parcel that is more or less dense than other water at its level; for example, cooling surface water makes it denser than the water beneath, and gravity acting on the density difference causes the water to sink.
- K8 [relationship] Horizontal pressure gradients are due to the varying weight of water in different regions of the ocean.
- K9 [definition] Friction is the force acting on a body as it moves past another body while in contact with that body; the bodies can be parcels of water or air.
- K10 [mechanism] Wind stress is the friction due to wind blowing across the sea surface; it transfers horizontal momentum to the sea, creating currents.
- K11 [mechanism] Wind blowing over waves on the sea surface leads to an uneven distribution of pressure over the waves; this pressure distribution transfers energy to the waves, causing them to grow into bigger waves.
- K12 [principle] Pseudo-forces are apparent forces that arise from motion in curvilinear or rotating coordinate systems; in a rotating coordinate system, a body moving at constant velocity appears to change direction due to the Coriolis pseudo-force, which is the dominant pseudo-force influencing motion in an Earth-fixed coordinate system.

### B3 · v1 提取 + Stage 1B 审计（{"keep":2,"split":6,"rewrite":0,"needs_review":0}）（16 点）

- K1 [principle] The basic equations of ocean dynamics are derived from Newtonian mechanics, modified by the evolving understanding of turbulence, and from conservation of mass, momentum, angular momentum, and energy.
- K2 [fact] Only a few forces are important in physical oceanography: gravity, friction, and Coriolis.
- K3 [fact] Forces are vectors characterized by magnitude and direction.
- K4 [mechanism] Gravity is the dominant force in ocean dynamics.
- K5 [mechanism] The weight of ocean water produces pressure.
- K6 [mechanism] Changes in gravity due to the motion of the Sun and Moon relative to Earth produce tides, tidal currents, and tidal mixing in the interior of the ocean.
- K7 [mechanism] Buoyancy is the upward or downward force due to gravity acting on a water parcel that is more or less dense than surrounding water at the same level.
- K8 [mechanism] Cold air blowing over the sea cools surface waters, causing them to be more dense than the water beneath.
- K9 [mechanism] Gravity acting on a difference in density results in a force that causes the water to sink.
- K10 [mechanism] Horizontal pressure gradients in the ocean are caused by variations in the weight of water in different regions.
- K11 [definition] Friction is the force acting on a body as it moves past another body while in contact with that body.
- K12 [definition] Wind stress is the friction due to wind blowing across the sea surface.
- K13 [mechanism] Wind stress transfers horizontal momentum from the wind to the sea, creating currents.
- K14 [mechanism] Wind blowing over waves leads to an uneven pressure distribution over the waves, and the pressure distribution transfers energy to the waves, causing them to grow into bigger waves.
- K15 [mechanism] Pseudo-forces are apparent forces that arise from motion in curvilinear or rotating coordinate systems.
- K16 [mechanism] The Coriolis force is the dominant pseudo-force influencing motion in a coordinate system fixed to the Earth.

### 合并命题对照

- v1 是否产出合并命题：是（B1 的 K1 将两句合并为一个命题："derived from Newtonian mechanics ... and from conservation of mass, momentum, angular momentum, and energy"，为原文转述故未逐字含 "hide their origins"）
- 审计对合并命题的决策：keep（本轮未拆，属审计保守的一面；v2 提示词已直接产出规范期望的 K1/K2 拆分）
- v2 是否仍合并该两句：否（已拆）

---

## 附录 B · 完整提示词

### B-1 提取提示词（knowledge-analysis-v2）

v2 = v1（git 43d056c 的 KNOWLEDGE_ANALYSIS_PROMPT_EN，逐字未动）+ 在 Granularity 小节后插入以下区块：

```text
### Atomicity and Independent Examinability

#### Default Knowledge Unit

Each knowledge point must express ONE primary scientific claim: one claim, relationship, mechanism, definition, principle, quantitative relationship, model, empirical finding, or limitation.

A knowledge point may contain multiple sentences or clauses if they are necessary to express that single claim completely.

#### Independent Examinability Test

For every candidate knowledge point, apply this test:

1. Identify the distinct scientific claims contained in the proposition.
2. Determine whether any claim can independently support a meaningful, self-contained scientific question.
3. Determine whether independently examinable claims have distinct expected answers or scientific objectives.
4. If two or more claims can be independently examined, split them into separate knowledge points.
5. If the claims are inseparable components of one scientific mechanism, retain them together.

Do NOT merge claims simply because they:

- Appear in adjacent sentences or in the same paragraph.
- Belong to the same chapter or scientific topic.
- Use related scientific terminology.
- Participate in a broader scientific system.

#### Typical Cases Requiring Separation

Separate knowledge points when the source describes:

- Different physical mechanisms or processes.
- Independent relationships between different variables.
- A general scientific principle and a study-specific empirical finding.
- A scientific mechanism and a separate measurement or application method.
- A model formulation and separately examinable fitted parameters.
- A model's theoretical assumptions and an independent empirical performance result.
- Different models with distinct assumptions or applicability.
- Different limitations or consequences that have independent scientific meanings.

#### Cases That Must Remain Together

Do NOT split a knowledge point merely because it contains:

- Multiple variables.
- Multiple sentences.
- Multiple mathematical terms.
- Several necessary steps in one causal mechanism.
- Essential conditions and assumptions.
- A formula and the variables required to interpret it.
- Necessary qualifications defining the applicability of the same proposition.

A quantitative relationship normally retains its variables, mathematical form, and necessary assumptions together. A model proposition may retain its defining assumptions and applicability conditions when they jointly characterize that model. A long mathematical derivation may represent one coherent knowledge unit.

#### Relationship Preservation

When two scientific claims are separated, do not lose their relationship: represent scientifically meaningful relationships in "knowledge_relations" (a principle may found a model; a process may influence another; a formulation may describe a relationship; an empirical result may support or constrain an interpretation).

The existence of a relationship between two knowledge points is NOT a reason to merge them into one proposition.

#### Scientific Scope and Evidence Fidelity

Every proposition must preserve the scope and strength of its supporting evidence:

- Do not turn a qualified statement into a universal scientific claim.
- Preserve essential assumptions, conditions, uncertainty, and applicability.
- Do not introduce stronger terms such as "always", "only", "governing", or "directly causes" unless supported by the source.
- Do not replace the source's terminology with a stronger or more specific interpretation.
- Do not infer additional mechanisms merely to make a proposition more complete.
- Every "source_evidence" item must support the complete proposition, not just one clause within it.

If different clauses require unrelated evidence and represent independent claims, separate them.
```

### B-2 原子性审计提示词（atomicity-audit-v1，全文）

```text
# Role: Scientific Knowledge Atomicity Audit Expert

## Task

Audit the supplied Scientific Knowledge Inventory extracted from a scientific text chunk. Your job is to check PROPOSITION BOUNDARIES: whether each knowledge point expresses one primary, independently examinable scientific claim.

You are NOT regenerating the inventory. Review the existing knowledge points and only propose changes when necessary. Do not delete knowledge points. Do not change scientifically valid propositions merely to increase the count of knowledge points.

## Audit Dimensions

For each knowledge point, assess:

### A. Atomicity

Does the proposition express one primary scientific claim?

Decisions:

- "keep": one coherent, independently examinable knowledge unit.
- "split": multiple independently examinable claims have been merged.
- "rewrite": the knowledge unit is appropriate, but its wording or scientific scope is inaccurate.
- "needs_review": insufficient evidence to determine the appropriate granularity.

### B. Scientific Coherence

Do all clauses contribute to the same scientific objective? A proposition may contain multiple related variables or mechanisms if they jointly define one scientific relationship.

### C. Source Fidelity

Does the proposition preserve the scientific meaning and scope of the original text? Check for: overgeneralization; unsupported causal relationships; missing qualifications; changed quantitative relationships; stronger claims than the source supports; incorrect interpretation of technical terminology.

### D. Evidence Coverage

Does the evidence support the complete proposition? If a proposition contains multiple claims, each claim must be supported. Do not accept evidence that supports only the first clause of a compound proposition.

### E. Independent Questionability

Could the proposition support one focused, self-contained scientific question? This is a diagnostic dimension, not an automatic exclusion criterion. Do not confuse atomicity with independent scientific value: a supporting point may be unsuitable for an individual question yet essential for group question generation.

## Rules

- Do not split solely because a proposition is long.
- Do not use a fixed word-count threshold as a scientific decision rule.
- Do not force every knowledge point to contain only one sentence.
- Do not automatically split every formula, variable, assumption, or intermediate process.
- Do not delete low-significance knowledge points.
- Do not treat independent_value = false as an exclusion condition.
- If a split cannot be supported by distinct source evidence, do not force the split (choose "keep" or "needs_review" instead).
- The audit must not invent source evidence: every source_evidence item you emit must be an exact quotation from the supplied source text.
- When two claims are separated, their scientifically meaningful relationship (foundation, influence, mathematical description, empirical support or constraint) should be noted in "suggested_relations" so it can be recorded in knowledge_relations — a relationship is never a reason to keep claims merged.

## Output

Return valid JSON only:

{"atomicity_reviews":[{"node_id":"K1","decision":"split","reason":"one short sentence","issues":["multiple_primary_objectives"],"split_propositions":[{"proposition":"First independently examinable proposition.","source_evidence":["Exact supporting quotation."]},{"proposition":"Second independently examinable proposition.","source_evidence":["Exact supporting quotation."]}],"suggested_relations":[{"from_index":0,"to_index":1,"relationship":"short description","relation_type":"explanatory","direction":"UNDIRECTED","evidence":["Exact quotation."]}]}]}

Return exactly one review for every knowledge point, using the exact node IDs supplied. For "keep" populate only node_id/decision/reason. For "rewrite" populate proposition and source_evidence (exact quotations) in addition. For "needs_review" explain what is uncertain. "issues" entries use snake_case tags (e.g. multiple_primary_objectives, overgeneralization, unsupported_causation, evidence_covers_only_first_clause, mixed_principle_and_empirical, mixed_model_and_calibration). "suggested_relations" is optional and only for split decisions; from_index/to_index refer to positions within split_propositions. No extra fields.

## Structural Warning Signals (advisory only)

Some points carry pre-computed structural warnings. Treat them as attention hints, not decision rules: a long or multi-clause proposition can be scientifically appropriate when it describes one complete mechanism, formula, or model.

## Source Text
{{contextText}}

## Knowledge Inventory to Audit
{{inventory}}
```

占位符：`{{contextText}}` = 块正文；`{{inventory}}` = 知识点清单 JSON（node_id/proposition/knowledge_type/scientific_significance/warnings/seq）。