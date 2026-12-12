# 聚焦导向提取（knowledge-analysis-v3）回归报告

- 模型：primary（temperature 0 / maxTokens 32768 / jsonMode true）
- 基线：现行产物（v2 提示词 + 原子性审计，共 642 点）

## Case A · Echo sounding & ocean-depth measurement（回声测深：原理/频率/走时/精度）

**块 5**（12989 字符；3. The Physical Setting）

| | 点数 | 命题 |
|---|---|---|
| 基线 v2（含原子性审计拆分） | 16 | 见下 |
| 新 v3（聚焦提取） | 9 | 见下 |
| 新 v3 + 聚焦审计应用 | 10 | 审计：keep 8 / split 1 / rewrite 0 / merge 0 / needs_review 0 |

### 基线命题（v2）

- **K1** [quantitative_relationship] An echo sounder measures ocean depth by transmitting a 10–30 kHz sound burst, receiving the echo from the sea floor, and multiplying the pulse travel time by the sound velocity to obtain twice the ocean depth.
- **K2** [limitation] Echo sounders make the most accurate measurements of ocean depth, with an accuracy of about ±1%.
- **K3** [limitation] Echo-sounding track data are not well distributed: tracks tend to be far apart in the southern hemisphere, even near Australia, and closer together in well-mapped areas such as the North Atlantic.
- **K4** [definition] To a very good approximation, the sea surface is a particular level surface called the geoid; a level surface is a surface of constant gravitational potential and is everywhere perpendicular to gravity.
- **K5** [mechanism] A seamount’s excess mass relative to displaced water increases local gravity and attracts water toward it; because the sea surface must remain perpendicular to gravity, it develops a slight bulge above the seamount, typically 1–20 m high over 100–200 km, while mass-deficient trenches produce a sea-surface depression.
- **K6** [limitation] The correspondence between the shape of the sea surface and the depth of the water is not exact; it depends on the strength of the sea floor, the age of the sea-floor feature, and the thickness of sediments, so the relationship between gravity and sea-floor topography varies from region to region.
- **K7** [limitation] Because the gravity–topography relationship varies regionally, depths measured by acoustic echo sounders are used to determine regional relationships, and altimetry is used to interpolate between echo-sounder measurements.
- **K8** [application] Satellite altimeter systems use a radar to measure the height of the satellite above the sea surface and a tracking system to determine the satellite height in geocentric coordinates, thereby measuring the height of the sea surface relative to Earth's center of mass.
- **K9** [application] Topex/Poseidon and Jason were specially designed to make extremely accurate measurements of sea-surface height, measuring it with an accuracy of ±0.05 m.
- **K10** [quantitative_relationship] Sound speed in seawater varies with temperature, salinity, and pressure/depth; under typical oceanic conditions it is usually 1450–1550 m/s, with approximate sensitivities of 40 m/s per 10°C rise in temperature, 16 m/s per 1000 m increase in depth, and 1.5 m/s per 1 increase in salinity, so temperature and depth/pressure are primary causes of variability while salinity variations have little influence.
- **K11** [mechanism] Plotted against depth, ocean sound speed usually has a minimum near 1000 m; this depth of minimum speed is called the sound channel, which occurs in all oceans, usually reaches the surface at very high latitudes, and typically lies between about 10 m and 1200 m depending on geographical area.
- **K12** [mechanism] Sound rays that leave the sound channel at small angles to the horizontal are refracted back toward the channel center (upward-going rays bent downward and downward-going rays bent upward), so sound in the channel can travel very far, sometimes halfway around the Earth.
- **K13** [quantitative_relationship] Acoustic absorption in seawater reduces sound intensity exponentially with distance according to I = I0 exp(−kx), where the absorption coefficient k depends on frequency; typical k values are about 0.08 dB/km at 1000 Hz and 50 dB/km at 100,000 Hz, so high-frequency sound is strongly attenuated while 30 kHz echo-sounder signals are little attenuated on a round trip to the seafloor.
- **K14** [empirical_finding] By combining echo-sounder data with GEOSAT and ERS–1 altimeter data, Smith and Sandwell (1997) produced maps of the sea floor with a horizontal resolution of 5–10 km and a global average depth accuracy of 100 m.
- **K15** [empirical_finding] Digitized echo-sounder data, supplemented with data from altimetric satellites, have been combined into digital data sets used to produce maps of the sea floor with horizontal resolution around 3 km.
- **K16** [application] Because low-frequency sound can be heard at great distances, seafloor microphone arrays such as SOSUS have been used to detect submarines and have also been used to track whales up to 1,700 km away and to locate sub-sea volcanic eruptions.

### 新命题（v3 + 聚焦审计）

- **K1** [mechanism] An echo sounder measures ocean depth by transmitting a sound pulse, receiving its seafloor echo, and converting the two-way travel time using the speed of sound; it is the most accurate depth-measurement method, with accuracy of about ±1%.
- **K2** [mechanism] The sea surface approximates a level surface called the geoid, which is perpendicular to gravity; local excess mass such as a seamount increases gravity and attracts water, producing a slight bulge above the seafloor feature.
- **K3** [application] ⌈split⌉ Satellite altimeter systems use radar to measure the satellite's height above the sea surface and a tracking system to determine the satellite's height in geocentric coordinates, thereby measuring sea-surface height relative to Earth's center of mass and hence the shape of the sea surface.
- **K4** [application] ⌈split⌉ The correspondence between sea-surface shape and water depth is not exact and varies regionally with seafloor strength, feature age, and sediment thickness; echo-sounder depths are used to determine regional gravity-topography relationships, so altimetry interpolates between acoustic echo-sounder measurements.
- **K5** [application] Global bathymetric charts and digital seafloor data sets are produced by digitizing and merging echo-sounder tracks with satellite-altimeter data, improving global coverage and horizontal resolution.
- **K6** [principle] Sound is the only convenient means for transmitting information over great distances in the ocean and is used to measure seafloor properties, depth, temperature, and currents, as well as by marine animals for navigation, communication, and foraging.
- **K7** [relationship] Sound speed in seawater depends primarily on temperature and pressure (depth) and only weakly on salinity; for typical ocean conditions it ranges from about 1450 to 1550 m/s.
- **K8** [mechanism] A vertical minimum in sound speed, typically near 1000 m depth, forms the sound channel; refraction bends sound rays toward this minimum, allowing sound to propagate very long distances within the channel.
- **K9** [mechanism] Sound absorption causes acoustic intensity to decrease exponentially with distance; the absorption coefficient depends on frequency, so attenuation varies strongly with sound frequency.
- **K10** [application] Long-range propagation of low-frequency sound enables passive acoustic surveillance; US Navy seafloor microphone arrays have been used to track whales up to 1,700 km away and to locate sub-sea volcanic eruptions.

## Case B · Ocean-atmosphere heat fluxes（bulk 公式：风应力/感热/潜热）

**块 7**（19573 字符；5. The Oceanic Heat Budget）

| | 点数 | 命题 |
|---|---|---|
| 基线 v2（含原子性审计拆分） | 47 | 见下 |
| 新 v3（聚焦提取） | 13 | 见下 |
| 新 v3 + 聚焦审计应用 | 15 | 审计：keep 8 / split 2 / rewrite 3 / merge 0 / needs_review 0 |

### 基线命题（v2）

- **K1** [empirical_finding] About half of the solar energy reaching Earth is absorbed by the ocean and land and temporarily stored near the surface, while only about one fifth of the available solar energy is directly absorbed by the atmosphere.
- **K2** [mechanism] Of the solar energy absorbed by the ocean, most is released locally to the atmosphere mainly by evaporation and infrared radiation, and the remainder is transported by currents to other areas, especially midlatitudes.
- **K3** [principle] Heat lost by the tropical ocean is the major source of heat needed to drive the atmospheric circulation.
- **K4** [definition] Heat flux is the transfer of heat across or through a surface.
- **K5** [definition] Changes in energy stored in the upper ocean result from an imbalance between heat input and output through the sea surface.
- **K6** [definition] Heat and water fluxes change the density of surface waters and hence their buoyancy.
- **K7** [definition] The sum of the heat and water fluxes is often called the buoyancy flux.
- **K8** [principle] Conservation of heat for a volume of water is expressed by Q = Q_SW + Q_LW + Q_S + Q_L + Q_V, where Q is the resultant heat gain or loss.
- **K9** [principle] The sum of the heat fluxes into or out of a volume of water is the heat budget.
- **K10** [principle] The total flux of energy into and out of the ocean must be zero, otherwise the ocean as a whole would heat up or cool down.
- **K11** [quantitative_relationship] The change in temperature of a mass of water is related to its change in energy by ΔE = Cp m Δt, and for seawater Cp is about 4.0×10^3 J kg^-1 °C^-1, so about 4,000 J are required to heat 1.0 kg of seawater by 1.0°C.
- **K12** [quantitative_relationship] Using the text's heat capacities, seasonal exchange depths of about 100 m for ocean and 1 m for land, densities of 1000 kg/m^3 for water and 3000 kg/m^3 for rock, and typical seasonal temperature changes, the calculated seasonal heat storage in the ocean is about 100 times that on land.
- **K13** [relationship] The large seasonal heat storage of the ocean compared with land has important consequences, including that the seasonal range of air temperatures on land increases with distance from the ocean.
- **K14** [relationship] The seasonal range of air temperature on land can exceed 40°C in the center of continents and reach 60°C in Siberia.
- **K15** [relationship] Typical range of temperature over the ocean and along coasts is less than 10°C.
- **K16** [relationship] The variability of water temperatures is still smaller.
- **K17** [relationship] Incoming solar radiation is primarily determined by latitude, season, time of day, and cloudiness.
- **K18** [relationship] Solar inclination and cloudiness dominate the factors influencing insolation, while absorption by ozone, water vapor, aerosols, and dust are much weaker.
- **K19** [relationship] The average annual value of insolation is in the range 30 W/m^2 < Q_SW < 260 W/m^2.
- **K20** [mechanism] The sea surface radiates approximately as a blackbody having roughly the temperature of the water, about 290 K.
- **K21** [mechanism] The spectral distribution of sea-surface radiation is given by Planck's equation, and seawater at 290 K radiates most strongly near 10 μm.
- **K22** [mechanism] These wavelengths are strongly absorbed by clouds and somewhat by water vapor.
- **K23** [mechanism] Absorption in other bands depends on atmospheric CO2 concentration; as CO2 increases, these windows close and more radiation is trapped by the atmosphere.
- **K24** [mechanism] Because the atmosphere is mostly transparent to incoming sunlight but somewhat opaque to outgoing infrared radiation, it traps radiation.
- **K25** [mechanism] The trapped radiation, coupled with convection, keeps Earth's surface about 33°C warmer than it would be in the absence of a convecting, wet atmosphere in thermal equilibrium with space; this effect is known as the greenhouse effect.
- **K26** [mechanism] CO2, water vapor, methane, and ozone are important greenhouse gases.
- **K27** [relationship] Water vapor and clouds influence the net loss of infrared radiation more than surface temperature.
- **K28** [relationship] Hot tropical regions lose less heat than cold polar regions.
- **K29** [relationship] The average annual value of net infrared flux is in the range -60 W/m^2 < Q_LW < -30 W/m^2.
- **K30** [relationship] Latent heat flux is influenced primarily by wind speed and relative humidity; high winds and dry air evaporate much more water than weak winds with relative humidity near 100%.
- **K31** [relationship] In polar regions, evaporation from ice-covered ocean is much less than from open water.
- **K32** [relationship] In the Arctic, most heat lost from the sea is through leads, so the percent open water is very important for the Arctic heat budget.
- **K33** [relationship] The average annual value of latent-heat flux is in the range -130 W/m^2 < Q_L < -10 W/m^2.
- **K34** [relationship] Sensible heat flux is influenced by wind speed and air-sea temperature difference; high winds and large temperature differences cause high fluxes.
- **K35** [relationship] The average annual value of sensible-heat flux is in the range -42 W/m^2 < Q_S < -2 W/m^2.
- **K36** [application] There is only one accurate method for calculating fluxes of sensible and latent heat and momentum at the sea surface: direct measurement of turbulent quantities in the atmospheric boundary layer by gust probes on low-flying aircraft or offshore platforms.
- **K37** [application] Gust-probe measurements must be made in the surface layer of the atmospheric boundary layer, usually within 30 m of the sea surface, because fluxes are independent of height in this layer.
- **K38** [application] Fluxes are calculated from the correlation of vertical wind with horizontal wind, humidity, or temperature.
- **K39** [application] Very few such measurements have been made; they are expensive, cannot be used for heat fluxes averaged over many days or large areas, and are used mainly to calibrate other methods.
- **K40** [model] Bulk formulas estimate turbulent fluxes from globally measurable variables using observed correlations; for sensible and latent heat and momentum, these correlations are called bulk formulas.
- **K41** [model] Wind stress is given by T = ρa CD U10^2.
- **K42** [model] Sensible heat flux is given by Q_S = ρa Cp CS U10 (ts - ta).
- **K43** [model] Latent heat flux is given by Q_L = ρa LE CL U10 (qs - qa).
- **K44** [model] The specific humidity at the sea surface q_s is calculated from t_s assuming the air at the surface is saturated with water vapor.
- **K45** [model] Assuming constant atmospheric absorption, insolation can be calculated as Insolation = S(1 - A) - C, where S = 1365 W/m^2 is the solar constant, A is albedo, and C is a constant including absorption by ozone and other atmospheric gases and cloud droplets.
- **K46** [model] Q_SW calculated from satellite data has an accuracy of 5–7%.
- **K47** [model] Recent work suggests that the basic constant-absorption idea may be incomplete and that atmospheric absorption may be a function of cloudiness.

### 新命题（v3 + 聚焦审计）

- **K1** [definition] A heat flux is the transfer of heat across or through a surface, and because heat and water fluxes change the density of surface waters, their sum is often called the buoyancy flux.
- **K2** [principle] The oceanic heat budget sums the major sea-surface heat fluxes—insolation, net infrared radiation, sensible heat flux, latent heat flux, and advection—and for the ocean as a whole the net energy flux must balance to zero.
- **K3** [quantitative_relationship] The change in stored heat energy of seawater is related to its temperature change by ΔE = C_p m Δt, where seawater's specific heat at constant pressure is about 4.0×10^3 J kg^-1 °C^-1.
- **K4** [relationship] ⌈split⌉ Heat lost by the tropical ocean is the major source of heat needed to drive the atmospheric circulation.
- **K5** [relationship] ⌈split⌉ The thermal energy transported by ocean currents is not steady, and significant changes in transport, particularly in the Atlantic, may have been important for the development of the ice ages.
- **K6** [empirical_finding] Seasonal heat storage in the ocean is about two orders of magnitude greater than in land because the ocean has a larger effective heat capacity and exchanging mass, which moderates seasonal air-temperature ranges over the ocean and coasts compared with continental interiors.
- **K7** [relationship] Insolation is primarily determined by latitude, season, time of day, and cloudiness through the sun's height, day length, absorbing area, atmospheric attenuation, and surface reflectivity, with solar inclination and cloudiness dominant.
- **K8** [mechanism] ⌈rewrite⌉ Because the atmosphere is mostly transparent to incoming sunlight but somewhat opaque to outgoing infrared radiation, it traps heat; this greenhouse effect, coupled with atmospheric convection, keeps Earth's surface 33°C warmer than it would be in the absence of a convecting, wet atmosphere but in thermal equilibrium with space.
- **K9** [relationship] Clouds and atmospheric water vapor influence net infrared loss from the ocean more than surface temperature does; for example, thicker cloud decks reduce heat escape to space.
- **K10** [relationship] ⌈split⌉ Latent heat flux is influenced primarily by wind speed and relative humidity; high winds and dry air increase evaporation.
- **K11** [relationship] ⌈split⌉ Sensible heat flux is influenced by wind speed and air-sea temperature difference; high winds and large temperature differences cause high fluxes.
- **K12** [application] ⌈rewrite⌉ Direct measurement of turbulent fluxes of sensible heat, latent heat, and momentum requires fast-response gust probes in the atmospheric surface layer; such measurements are expensive and sparse, cannot be used for averages over many days or large areas, and are used only to calibrate other flux methods.
- **K13** [application] Radiometers on ships, offshore platforms, and small islands directly measure incoming solar and infrared radiative fluxes; well-calibrated wideband radiometers can achieve about 3% accuracy.
- **K14** [model] Bulk formulas estimate sensible and latent heat fluxes and wind stress from routinely measured near-surface variables such as wind speed, air-sea temperature difference, and humidity difference, enabling global flux estimates from observable correlations.
- **K15** [application] ⌈rewrite⌉ Because direct flux measurements cannot provide long-term global coverage, global heat and water flux fields are calculated indirectly from practical observations and models, using bulk formulas for turbulent heat and momentum fluxes and separate satellite, ship, and numerical weather-prediction/reanalysis methods for radiative and rainfall fluxes.

## Case C · Linear surface-wave theory（色散/相速/群速/深浅水极限）

**块 34**（13267 字符；16. Ocean Waves）

| | 点数 | 命题 |
|---|---|---|
| 基线 v2（含原子性审计拆分） | 9 | 见下 |
| 新 v3（聚焦提取） | 11 | 见下 |
| 新 v3 + 聚焦审计应用 | 12 | 审计：keep 10 / split 1 / rewrite 0 / merge 0 / needs_review 0 |

### 基线命题（v2）

- **K1** [model] Under the linear-wave assumptions of infinitesimal amplitude (ka ≈ 0), two-dimensional propagation in the x-direction, and negligible Coriolis force and viscosity, the sea-surface elevation is ζ = a sin(kx − ωt), with angular frequency ω = 2πf = 2π/T and wave number k = 2π/L, where T is wave period and L is wavelength.
- **K2** [quantitative_relationship] The wave frequency and wave number of linear surface gravity waves are related by the dispersion relation ω² = gk tanh(kd), where d is water depth and g is gravitational acceleration; for deep water (d > L/4) it reduces to ω² = gk, and for shallow water (d < L/11) it reduces to ω² = gk²d, with these limits giving a dispersion relation accurate within about 10%.
- **K3** [quantitative_relationship] Phase velocity is c = ω/k = L/T, the speed at which a wave crest or particular phase propagates; using the deep-water dispersion relation c = √(g/k) = g/ω, so phase speed depends on wavelength or frequency and deep-water waves are dispersive, whereas in shallow water c = √(gd), independent of wavelength, so shallow-water waves are non-dispersive.
- **K4** [quantitative_relationship] Group velocity is defined by c_g = ∂ω/∂k and is the velocity at which a group of waves and wave energy propagate; for deep-water waves c_g = g/(2ω) = c/2, so groups move at half the phase speed, while for shallow-water waves c_g = √(gd) = c.
- **K5** [quantitative_relationship] Wave energy per unit horizontal area is E = ρ_w g ⟨ζ²⟩, where ρ_w is water density, g is gravity, and ⟨ζ²⟩ is the time or space average of the squared sea-surface displacement.
- **K6** [quantitative_relationship] Significant wave height H_1/3 is defined as the mean height of the highest one-third of waves in a wave record; for a sea with a narrow range of wave frequencies, it is related to the standard deviation of sea-surface displacement by H_1/3 = 4⟨ζ²⟩^(1/2).
- **K7** [model] For finite but small amplitude (ka ≪ 1 but not zero), nonlinear ocean-surface waves can be represented by a Stokes expansion with higher harmonics; the resulting Stokes wave has sharpened crests and flattened troughs, and its maximum amplitude is a_max = 0.07L (ka = 0.44).
- **K8** [principle] For weakly nonlinear surface waves, n free waves can interact to produce another free wave only if their frequencies and vector wave numbers satisfy sum-zero resonance conditions, Σ±ω_i = 0 and Σ±k_i = 0; the minimum is three interacting waves producing a fourth, and such interactions are weak, requiring many wavelengths and periods.
- **K9** [mechanism] In general, surface waves carry no net mass flux but do carry a momentum flux; in a Stokes wave, particle paths are nearly circular but fail to close, producing a near-surface mass transport called Stokes drift, which is balanced by an equal opposite transport at depth so there is no net mass flux.

### 新命题（v3 + 聚焦审计）

- **K1** [fact] ⌈split⌉ Wind-generated offshore waves are sea-surface undulations with typical heights around a meter and wavelengths around 50-100 meters, whose height and wavelength vary randomly in time and space and which may be generated by local wind or by distant storms.
- **K2** [fact] ⌈split⌉ Tides are another type of sea-surface wave, with wavelengths of thousands of kilometers, generated by slow, very small changes in gravity due to the motion of the sun and the moon relative to Earth.
- **K3** [model] Linear surface-wave theory assumes infinitesimally small wave amplitude, two-dimensional propagation, and negligible Coriolis force and viscosity, allowing sea-surface elevation to be represented as a sinusoid.
- **K4** [quantitative_relationship] The dispersion relation relates wave frequency and wavenumber to water depth, with deep-water and shallow-water approximations valid when the depth is much greater than or much less than the wavelength, respectively.
- **K5** [quantitative_relationship] Phase velocity is the speed at which a wave crest or particular phase propagates; in deep water it depends on wavelength so longer waves travel faster, making deep-water waves dispersive, whereas in shallow water it depends only on depth and is non-dispersive.
- **K6** [quantitative_relationship] Group velocity is the velocity at which a group of waves and wave energy propagate; for deep-water waves it is half the phase speed, while for shallow-water waves it equals the phase speed.
- **K7** [empirical_finding] Because deep-water waves are dispersive, waves from a distant storm arrive with lower frequencies first, and frequency-time wave-energy ridges can be used to infer the storm's distance and direction, as demonstrated by Munk and colleagues.
- **K8** [quantitative_relationship] Wave energy per unit area is related to the variance of sea-surface displacement through the water density and gravity.
- **K9** [definition] Significant wave height is defined as the mean height of the highest one-third of waves; for a narrow frequency range it equals four times the standard deviation of sea-surface displacement and is now calculated from measured wave displacement.
- **K10** [mechanism] When wave amplitude is finite but small, nonlinear effects can be expanded in powers of the steepness, producing Stokes waves with sharpened crests and flattened troughs and a maximum amplitude of about 0.07 times the wavelength in deep water.
- **K11** [mechanism] Free surface waves can interact to generate another free wave only when their frequencies and vector wavenumbers sum to zero; the interaction is weak, and the higher harmonics of a Stokes wave are bound rather than free waves.
- **K12** [mechanism] Surface waves generally carry no net mass flux but do carry momentum flux; in Stokes waves, near-surface forward Stokes drift is balanced by a return flow at depth, giving no net mass transport on a rotating Earth.

## Case D · Boussinesq approximation（假设/后果/适用条件）

**块 13**（13650 字符；7. Some Mathematics: The Equations of Motion）

| | 点数 | 命题 |
|---|---|---|
| 基线 v2（含原子性审计拆分） | 12 | 见下 |
| 新 v3（聚焦提取） | 8 | 见下 |
| 新 v3 + 聚焦审计应用 | 8 | 审计：keep 7 / split 0 / rewrite 1 / merge 0 / needs_review 0 |

### 基线命题（v2）

- **K1** [principle] For a fluid parcel, Newton's second law states that the total derivative of momentum equals the applied force, D(m v)/Dt = F; assuming constant mass gives Dv/Dt = F/m = f_m, where f_m is force per unit mass.
- **K2** [model] The general fluid momentum equation in an Earth-fixed rotating frame is Dv/Dt = -(1/rho)∇p - 2Ω × v + g + F_r, where pressure gradients, Coriolis force, gravity, and friction are the four important forces.
- **K3** [model] In Cartesian coordinates, the momentum equation expands into component equations with local time-derivative and advection terms, pressure-gradient terms, Coriolis terms involving latitude φ, and frictional components; under the assumption w << v, the 2Ωw cosφ term is dropped from equation (7.12a).
- **K4** [mechanism] The pressure-gradient acceleration in the x direction is derived by taking the net pressure force on a small fluid cube and dividing by its mass, giving a_x = -(1/rho) ∂p/∂x.
- **K5** [mechanism] The Coriolis term appears because currents are described in a reference frame fixed on Earth; the acceleration transformation from rotating to fixed frame contains the Coriolis term 2Ω × v and the centrifugal term Ω × (Ω × R), with the centrifugal term included in gravity.
- **K6** [relationship] Effective gravity is the sum of gravitational attraction per unit mass g_f = G M_E/R^2 and the centrifugal acceleration term -Ω × (Ω × R), so g = g_f - Ω × (Ω × R).
- **K7** [relationship] Because of the centrifugal acceleration, gravity does not point toward Earth's center of mass, and a plumb bob points at a small angle to the line directed to Earth's center.
- **K8** [relationship] As a result, Earth's surface including the ocean's surface is not spherical but an oblate ellipsoid, and a rotating fluid planet has an equatorial bulge.
- **K9** [quantitative_relationship] Conservation of mass for a compressible fluid gives the continuity equation ∂ρ/∂t + ∂(ρu)/∂x + ∂(ρv)/∂y + ∂(ρw)/∂z = 0, obtained by balancing mass flux into and out of a small volume against the rate of change of mass inside it.
- **K10** [model] The Boussinesq approximation assumes density is constant in the ocean except when multiplied by g in pressure calculations, and this greatly simplifies the equations of motion.
- **K11** [model] The Boussinesq approximation requires velocities and wave/disturbance phase speeds small compared with the speed of sound c, and vertical motion scale small compared with c^2/g.
- **K12** [model] Under these approximations, oceanic flows are ensured to be incompressible.

### 新命题（v3 + 聚焦审计）

- **K1** [principle] For a fluid parcel, Newton's second law is written as the material derivative of velocity equaling the force per unit mass, with pressure gradients, the Coriolis force, gravity, and friction as the important forces.
- **K2** [model] ⌈rewrite⌉ In Cartesian coordinates, the momentum equation becomes three component equations containing local acceleration, nonlinear advection, pressure-gradient, latitude-dependent Coriolis, gravity, and friction terms; under the assumption w << v, the Coriolis term 2Ωw cosφ is dropped from the x-component equation.
- **K3** [mechanism] The pressure-gradient force on a small fluid cube is the difference in pressure forces across opposite faces, yielding a net force per unit volume of −∂p/∂x and an acceleration −(1/ρ)∂p/∂x in the x direction.
- **K4** [mechanism] The Coriolis force appears because currents are described in an Earth-fixed rotating frame; acceleration in the fixed frame includes the Coriolis term 2Ω×v plus a centrifugal acceleration, and the centrifugal term is included in gravity.
- **K5** [relationship] Gravity in the momentum equation is effective gravity: gravitational attraction per unit mass plus centrifugal acceleration, g = g_f − Ω×(Ω×R), so gravity does not point exactly toward Earth's center and Earth's surface is oblate.
- **K6** [principle] Conservation of mass for a fluid is expressed by the continuity equation, in which the local rate of change of density plus the divergence of mass flux equals zero; for compressible flow this is ∂ρ/∂t + ∂(ρu)/∂x + ∂(ρv)/∂y + ∂(ρw)/∂z = 0.
- **K7** [model] The Boussinesq approximation treats density as constant except where it multiplies gravity in pressure calculations, provided velocities and wave phase speeds are small compared with the speed of sound and vertical scales are small compared with c²/g; it implies incompressible flow and reduces the continuity equation to a divergence-free velocity field.
- **K8** [limitation] The three momentum components plus the continuity equation form four nonlinear partial differential equations for u, v, w, and p; with no-normal-flow and no-slip boundary conditions, exact solutions are rare, so simplified analytical or numerical solutions are required.

## Case E · Multiple distinct mechanisms（浅化/折射/潮汐等多机制）

**块 37**（9561 字符；17. Coastal Processes and Tides）

| | 点数 | 命题 |
|---|---|---|
| 基线 v2（含原子性审计拆分） | 18 | 见下 |
| 新 v3（聚焦提取） | 9 | 见下 |
| 新 v3 + 聚焦审计应用 | 9 | 审计：keep 8 / split 0 / rewrite 1 / merge 0 / needs_review 0 |

### 基线命题（v2）

- **K1** [quantitative_relationship] In water shallower than about one-quarter deep-water wavelength, wave phase and group velocities depend on depth; because wave period and frequency are invariant, the finite-depth dispersion relation gives L/L0 = c/c0 = sin(alpha)/sin(alpha0) = tanh(2πd/L), with deep-water L0 = gT^2/(2π) and c0 = gT/(2π).
- **K2** [mechanism] Spatial variations in offshore water depth can focus or defocus wave energy: group velocity is faster in deeper water, wave crests deform, and wave energy propagating perpendicular to crests is refracted out of deeper regions, focusing energy into headlands and making breakers there larger than in bays.
- **K3** [mechanism] As waves move into shallow water, group velocity becomes small, wave energy per square meter of sea surface increases, and nonlinear terms become important; these processes cause steepening with short steep crests and broad shallow troughs. When the crest slope becomes sufficiently steep, the wave breaks, and breaker shape depends on bottom slope and offshore wave steepness.
- **K4** [mechanism] After breaking, a bore carries water to the beach and leaves water inside the breaker zone; this water returns offshore by first moving parallel to the beach as an along-shore current and then flowing offshore in a narrow, swift rip current, whose strength depends on breaking-wave height and frequency and on onshore wind.
- **K5** [mechanism] Low-frequency variability in breaker height produces low-frequency variability in the along-shore current, which drives an edge wave attached to the beach; such edge waves have periods of a few minutes, along-shore wavelengths around a kilometer, and amplitudes that decay exponentially offshore.
- **K6** [mechanism] Tsunamis are low-frequency ocean waves generated by submarine earthquakes; sudden sea-floor motion over distances of a hundred or more kilometers generates waves with periods of 15–40 minutes, which behave as shallow-water waves and can slow and refract near the coast to surge to heights of ten or more meters above sea level.
- **K7** [empirical_finding] Tsunami wave amplitudes are relatively large shoreward of submarine ridges and relatively low shoreward of submarine valleys, provided the features extend into deep water.
- **K8** [empirical_finding] Tsunami wave amplitudes are decreased by coral reefs bordering the coast.
- **K9** [empirical_finding] Some bays have a funneling effect on tsunami waves, whereas long estuaries attenuate them.
- **K10** [empirical_finding] Tsunami waves can bend around circular islands without great loss of energy, but are considerably smaller on the backsides of elongated, angular islands.
- **K11** [mechanism] Storm surge is the increase in sea level caused when storm winds blow over shallow continental shelves and pile water against the coast.
- **K12** [mechanism] Ekman transport by winds parallel to the coast transports water toward the coast and causes a rise in sea level.
- **K13** [mechanism] Winds blowing toward the coast push water directly toward the coast.
- **K14** [mechanism] Wave run-up and other wave interactions transport water toward the coast, adding to the first two processes.
- **K15** [mechanism] Edge waves generated by the wind travel along the coast.
- **K16** [mechanism] The low pressure inside the storm raises sea level by one centimeter for each millibar decrease in pressure through the inverted-barometer effect.
- **K17** [mechanism] Storm surge adds to the tides, and high tides can change a relatively weak surge into a much more dangerous one.
- **K18** [model] To a crude first approximation, wind stress over shallow water produces a sea-surface slope according to ∂ζ/∂x = τ0/(ρgH), where ζ is sea level, x is horizontal distance, H is water depth, τ0 is wind stress, ρ is water density, and g is gravitational acceleration.

### 新命题（v3 + 聚焦审计）

- **K1** [mechanism] As waves propagate from deep water into water shallower than about one-quarter of their deep-water wavelength, their period and frequency remain constant while phase and group velocities and wavelength decrease and wave height increases; the dispersion relation is used to calculate these shoaling changes.
- **K2** [mechanism] Spatial variations in water depth refract shoaling waves and can focus or defocus wave energy, causing wave energy and breaker heights to be larger at headlands and smaller in adjacent bays.
- **K3** [mechanism] In shallow water, decreasing group velocity, increasing wave energy density, and nonlinear effects cause waves to steepen until the crest slope is steep enough to break; the breaker type depends on bottom slope and offshore wave steepness.
- **K4** [mechanism] Breaking waves leave water in the surf zone, and this water returns offshore via alongshore currents that turn into narrow, swift rip currents; rip strength depends on breaking-wave height and frequency and onshore wind.
- **K5** [mechanism] Minute-to-minute variations in breaker height produce low-frequency alongshore-current variability that drives beach-attached edge waves with periods of a few minutes, longshore wavelengths of about a kilometer, and offshore exponential decay.
- **K6** [mechanism] Tsunamis are low-frequency ocean waves generated by submarine earthquakes; their long periods make them shallow-water waves that propagate rapidly across ocean basins, remain inconspicuous in deep water, and can slow, refract, and surge to damaging heights near coasts.
- **K7** [empirical_finding] Tsunami wave amplitudes are strongly modified by seafloor topography, being relatively large shoreward of submarine ridges and relatively low shoreward of submarine valleys that extend into deep water or where coral reefs border the coast.
- **K8** [model] ⌈rewrite⌉ Numerical tsunami forecast models, such as NOAA's Method of Splitting Tsunami (MOST) model, initialize from an earthquake-induced seafloor deformation model, propagate the wave across ocean basins using nested grids that resolve the tsunami wavelength, calculate run-up and inundation when the wave comes ashore, and update their forcing with seafloor observations near the earthquake.
- **K9** [mechanism] Storm surges are increases in sea level produced when storm winds over shallow continental shelves pile water against the coast through multiple wind, wave, pressure, and tidal processes; to a first approximation, the sea-surface slope is proportional to wind stress and inversely proportional to water depth.

## Case F · Empirical results & fitted parameters（地中海箱模型 + 拟合值）

**块 12**（11639 字符；7. Some Mathematics: The Equations of Motion）

| | 点数 | 命题 |
|---|---|---|
| 基线 v2（含原子性审计拆分） | 17 | 见下 |
| 新 v3（聚焦提取） | 9 | 见下 |
| 新 v3 + 聚焦审计应用 | 10 | 审计：keep 8 / split 1 / rewrite 0 / merge 0 / needs_review 0 |

### 基线命题（v2）

- **K1** [principle] Fluid mechanics used in oceanography is based on Newtonian mechanics modified by our evolving understanding of turbulence.
- **K2** [principle] Conservation of mass, momentum, angular momentum, and energy lead to particular equations having names that hide their origins.
- **K3** [principle] Only a few forces are important in physical oceanography: gravity, friction, and Coriolis.
- **K4** [principle] Forces are vectors with magnitude and direction.
- **K5** [mechanism] Gravity is the dominant force in ocean dynamics.
- **K6** [mechanism] The weight of the water in the ocean produces pressure.
- **K7** [mechanism] Changes in gravity due to the motion of the Sun and Moon relative to Earth produce tides, tidal currents, and tidal mixing in the interior of the ocean.
- **K8** [mechanism] Buoyancy is an upward or downward force due to gravity acting on a water parcel that differs in density from surrounding water at its level; for example, cooling surface water makes it denser than underlying water and gravity acting on the density difference causes it to sink.
- **K9** [mechanism] Horizontal pressure gradients in the ocean are due to the varying weight of water in different regions.
- **K10** [mechanism] Friction is the force acting on a body as it moves past another body while in contact with that body.
- **K11** [mechanism] Wind stress is the friction due to wind blowing across the sea surface, and it transfers horizontal momentum to the sea, creating currents.
- **K12** [mechanism] Wind blowing over waves on the sea surface creates an uneven pressure distribution over the waves, and this pressure distribution transfers energy to the waves, causing them to grow.
- **K13** [mechanism] Pseudo-forces are apparent forces that arise from motion in curvilinear or rotating coordinate systems.
- **K14** [mechanism] The Coriolis force is a pseudo-force and is the dominant pseudo-force influencing motion in a coordinate system fixed to Earth.
- **K15** [quantitative_relationship] For a basin whose volume does not change, conservation of mass requires ρ_i V_i = ρ_o V_o; including precipitation P, evaporation E, and river inflow R gives V_i + R + P = V_o + E, equivalently V_o − V_i = (R + P) − E.
- **K16** [quantitative_relationship] Because salt is not deposited or removed from the sea, conservation of salt requires ρ_i V_i S_i = ρ_o V_o S_o, where S_i and S_o are inflow and outflow salinities, and ρ_i = ρ_o can usually be assumed with little error.
- **K17** [quantitative_relationship] The total derivative relates the acceleration of a particle to derivatives of the velocity field at a fixed point; in one dimension Dq/Dt = ∂q/∂t + u ∂q/∂x, and in three dimensions D/Dt = ∂/∂t + u·∇, with the transformation from particle-following to fixed coordinates converting a simple linear derivative into a nonlinear partial derivative.

### 新命题（v3 + 聚焦审计）

- **K1** [principle] The basic equations of ocean dynamics are derived from Newtonian mechanics, modified by turbulence, through conservation of mass, momentum, angular momentum, and energy.
- **K2** [fact] Only a few forces—gravity, friction, and the Coriolis force—are important in physical oceanography, with gravity as the dominant force that produces pressure through the weight of water.
- **K3** [mechanism] Gravity acting on density differences produces buoyancy forces that drive vertical motion, while horizontal pressure gradients arise from spatial variations in the weight of water.
- **K4** [mechanism] ⌈split⌉ Friction is the contact force between bodies in relative motion, and wind stress—friction due to wind blowing across the sea surface—transfers horizontal momentum to the sea, creating currents, while the uneven pressure distribution over waves transfers energy to the waves and causes them to grow.
- **K5** [mechanism] ⌈split⌉ Pseudo-forces are apparent forces that arise from motion in curvilinear or rotating coordinate systems, and the Coriolis force is the dominant pseudo-force influencing motion in an Earth-fixed coordinate system.
- **K6** [model] Geophysical fluid dynamics uses Cartesian coordinate approximations: the f-plane assumes constant Coriolis for regions small compared with Earth but larger than a few tens of kilometers, whereas the β-plane assumes Coriolis varies linearly with latitude for flows over areas as large as ocean basins.
- **K7** [definition] Ocean circulation is described by distinct current types, including permanent time-averaged general circulation, deep abyssal circulation driven by mixing, and wind-driven upper-ocean circulation.
- **K8** [definition] Ocean waves are classified by their restoring force or generation mechanism, including planetary waves dependent on Earth's rotation, surface waves restored by the air–sea density contrast, and internal waves restored by density stratification.
- **K9** [model] Conservation of mass and salt in a box model constrains basin exchanges and allows net evaporation to be calculated from salinity and volume transports when direct flux measurements are difficult.
- **K10** [relationship] The total derivative relates the acceleration of a fluid particle to derivatives of the velocity field at a fixed point and is used to derive the equations of fluid motion from Newton's second law.
