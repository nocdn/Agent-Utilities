import Foundation
import HealthKit

/// One kind of Health data agents can read, under the name they use for it.
struct HealthType {
    enum Kind { case quantity, category, record }

    let name: String
    /// HealthKit's identifier without its prefix, e.g. "HeartRate".
    let identifier: String
    let group: String
    let kind: Kind
    let objectType: HKObjectType
    /// Quantities: the unit values are given in, what agents see it called, and a factor (HealthKit's percentages are 0 to 1).
    var unit: HKUnit = .count()
    var label = ""
    var scale = 1.0
    /// Categories: what each value means. Empty when the event itself is all there is.
    var values: [Int: String] = [:]

    var sampleType: HKSampleType? { objectType as? HKSampleType }
    var quantityType: HKQuantityType? { objectType as? HKQuantityType }
    /// Steps add up; heart rates are averaged.
    var isCumulative: Bool { quantityType?.aggregationStyle == .cumulative }

    func value(_ quantity: HKQuantity) -> Double { quantity.doubleValue(for: unit) * scale }
}

/// Every Health data type the app reads. Types are looked up by identifier, so ones newer than the phone's iOS are
/// simply left out, and there is one place to add to when Apple adds more.
enum HealthCatalog {
    // MARK: Quantities

    /// (group, HealthKit unit, shown as, identifiers)
    private static let quantities: [(String, String, String, String)] = [
        ("activity", "count", "count", "StepCount FlightsClimbed PushCount SwimmingStrokeCount NikeFuel"),
        ("activity", "kcal", "kcal", "ActiveEnergyBurned BasalEnergyBurned"),
        ("activity", "min", "min", "AppleExerciseTime AppleMoveTime AppleStandTime"),
        ("activity", "km", "km", "DistanceWalkingRunning DistanceCycling DistanceWheelchair DistanceDownhillSnowSports DistanceCrossCountrySkiing DistancePaddleSports DistanceRowing DistanceSkatingSports"),
        ("activity", "m", "m", "DistanceSwimming UnderwaterDepth RunningStrideLength"),
        ("activity", "km/hr", "km/h", "RunningSpeed CyclingSpeed CrossCountrySkiingSpeed PaddleSportsSpeed RowingSpeed"),
        ("activity", "W", "W", "RunningPower CyclingPower CyclingFunctionalThresholdPower"),
        ("activity", "count/min", "rpm", "CyclingCadence"),
        ("activity", "ms", "ms", "RunningGroundContactTime"),
        ("activity", "cm", "cm", "RunningVerticalOscillation"),
        ("activity", "kcal/(kg*hr)", "MET", "PhysicalEffort"),
        ("activity", "appleEffortScore", "1-10", "WorkoutEffortScore EstimatedWorkoutEffortScore"),
        ("heart", "count/min", "bpm", "HeartRate RestingHeartRate WalkingHeartRateAverage HeartRateRecoveryOneMinute"),
        ("heart", "ms", "ms", "HeartRateVariabilitySDNN HeartRateVariabilityRMSSD"),
        ("heart", "ml/(kg*min)", "mL/kg/min", "VO2Max"),
        ("heart", "%", "%", "AtrialFibrillationBurden PeripheralPerfusionIndex"),
        ("heart", "mmHg", "mmHg", "BloodPressureSystolic BloodPressureDiastolic"),
        ("body", "kg", "kg", "BodyMass LeanBodyMass"),
        ("body", "cm", "cm", "Height WaistCircumference HipCircumference"),
        ("body", "count", "kg/m²", "BodyMassIndex"),
        ("body", "%", "%", "BodyFatPercentage"),
        ("body", "mcS", "µS", "ElectrodermalActivity"),
        ("vitals", "degC", "°C", "BodyTemperature BasalBodyTemperature"),
        ("vitals", "count/min", "breaths/min", "RespiratoryRate"),
        ("vitals", "%", "%", "OxygenSaturation BloodAlcoholContent"),
        ("vitals", "glucose", "mmol/L", "BloodGlucose"),
        ("vitals", "IU", "IU", "InsulinDelivery"),
        ("vitals", "L", "L", "ForcedExpiratoryVolume1 ForcedVitalCapacity"),
        ("vitals", "L/min", "L/min", "PeakExpiratoryFlowRate"),
        ("vitals", "count", "count", "InhalerUsage NumberOfTimesFallen NumberOfAlcoholicBeverages"),
        ("sleep", "degC", "°C", "AppleSleepingWristTemperature"),
        ("sleep", "count", "per hour", "AppleSleepingBreathingDisturbances"),
        ("mobility", "km/hr", "km/h", "WalkingSpeed"),
        ("mobility", "cm", "cm", "WalkingStepLength"),
        ("mobility", "%", "%", "WalkingAsymmetryPercentage WalkingDoubleSupportPercentage AppleWalkingSteadiness"),
        ("mobility", "m", "m", "SixMinuteWalkTestDistance"),
        ("mobility", "m/s", "m/s", "StairAscentSpeed StairDescentSpeed"),
        ("environment", "dBASPL", "dB", "EnvironmentalAudioExposure HeadphoneAudioExposure EnvironmentalSoundReduction"),
        ("environment", "min", "min", "TimeInDaylight"),
        ("environment", "count", "UV index", "UVExposure"),
        ("environment", "degC", "°C", "WaterTemperature"),
        ("nutrition", "kcal", "kcal", "DietaryEnergyConsumed"),
        ("nutrition", "mL", "mL", "DietaryWater"),
        ("nutrition", "g", "g", "DietaryProtein DietaryCarbohydrates DietaryFatTotal DietaryFatSaturated DietaryFatMonounsaturated DietaryFatPolyunsaturated DietaryFiber DietarySugar"),
        ("nutrition", "mg", "mg", "DietaryCaffeine DietarySodium DietaryPotassium DietaryCalcium DietaryMagnesium DietaryPhosphorus DietaryChloride DietaryCholesterol DietaryIron DietaryZinc DietaryManganese DietaryCopper DietaryVitaminC DietaryVitaminE DietaryVitaminB6 DietaryThiamin DietaryRiboflavin DietaryNiacin DietaryPantothenicAcid"),
        ("nutrition", "mcg", "µg", "DietaryVitaminA DietaryVitaminB12 DietaryVitaminD DietaryVitaminK DietaryFolate DietaryBiotin DietaryIodine DietarySelenium DietaryChromium DietaryMolybdenum"),
    ]

    // MARK: Categories

    private static let severity = [0: "present", 1: "not_present", 2: "mild", 3: "moderate", 4: "severe"]
    private static let presence = [0: "present", 1: "not_present"]
    private static let bleeding = [1: "unspecified", 2: "light", 3: "medium", 4: "heavy", 5: "none"]
    private static let test = [1: "negative", 2: "positive", 3: "indeterminate"]
    static let sleepStages = [0: "in_bed", 1: "asleep", 2: "awake", 3: "core", 4: "deep", 5: "rem"]

    /// (group, value names, identifiers)
    private static let categories: [(String, [Int: String], String)] = [
        ("activity", [0: "stood", 1: "idle"], "AppleStandHour"),
        ("heart", [:], "HighHeartRateEvent LowHeartRateEvent IrregularHeartRhythmEvent HypertensionEvent"),
        ("heart", [1: "low_fitness"], "LowCardioFitnessEvent"),
        ("sleep", sleepStages, "SleepAnalysis"),
        ("sleep", [:], "SleepApneaEvent"),
        ("mindfulness", [:], "MindfulSession"),
        ("mobility", [1: "low", 2: "very_low", 3: "still_low", 4: "still_very_low"], "AppleWalkingSteadinessEvent"),
        ("environment", [1: "loud"], "AudioExposureEvent"),
        ("environment", [1: "seven_day_limit"], "HeadphoneAudioExposureEvent"),
        ("hygiene", [:], "HandwashingEvent ToothbrushingEvent"),
        ("symptoms", severity, "AbdominalCramps Acne BladderIncontinence Bloating BreastPain ChestTightnessOrPain Chills Constipation Coughing Diarrhea Dizziness DrySkin Fainting Fatigue Fever GeneralizedBodyAche HairLoss Headache Heartburn HotFlashes LossOfSmell LossOfTaste LowerBackPain MemoryLapse Nausea NightSweats PelvicPain RapidPoundingOrFlutteringHeartbeat RunnyNose ShortnessOfBreath SinusCongestion SkippedHeartbeat SoreThroat VaginalDryness Vomiting Wheezing"),
        ("symptoms", presence, "MoodChanges SleepChanges"),
        ("symptoms", [0: "unspecified", 1: "no_change", 2: "decreased", 3: "increased"], "AppetiteChanges"),
        ("reproductive", bleeding, "MenstrualFlow BleedingAfterMenopause BleedingAfterPregnancy BleedingDuringPregnancy"),
        ("reproductive", [:], "IntermenstrualBleeding InfrequentMenstrualCycles IrregularMenstrualCycles PersistentIntermenstrualBleeding ProlongedMenstrualPeriods Lactation Pregnancy SexualActivity"),
        ("reproductive", [1: "dry", 2: "sticky", 3: "creamy", 4: "watery", 5: "egg_white"], "CervicalMucusQuality"),
        ("reproductive", [1: "unspecified", 2: "implant", 3: "injection", 4: "iud", 5: "vaginal_ring", 6: "oral", 7: "patch"], "Contraceptive"),
        ("reproductive", [1: "negative", 2: "lh_surge", 3: "indeterminate", 4: "estrogen_surge"], "OvulationTestResult"),
        ("reproductive", test, "PregnancyTestResult ProgesteroneTestResult"),
        ("reproductive", [1: "menopause", 2: "perimenopause", 3: "none"], "MenopausalState"),
    ]

    // MARK: Names

    /// Names that read better than HealthKit's own.
    private static let renamed = [
        "StepCount": "steps", "ActiveEnergyBurned": "active_energy", "BasalEnergyBurned": "resting_energy",
        "DistanceWalkingRunning": "walking_running_distance", "DistanceCycling": "cycling_distance", "DistanceSwimming": "swimming_distance",
        "DistanceWheelchair": "wheelchair_distance", "DistanceDownhillSnowSports": "snow_sports_distance",
        "DistanceCrossCountrySkiing": "cross_country_skiing_distance", "DistancePaddleSports": "paddle_sports_distance",
        "DistanceRowing": "rowing_distance", "DistanceSkatingSports": "skating_distance",
        "VO2Max": "vo2_max", "HeartRateVariabilitySDNN": "hrv_sdnn", "HeartRateVariabilityRMSSD": "hrv_rmssd",
        "HeartRateRecoveryOneMinute": "heart_rate_recovery", "WalkingHeartRateAverage": "walking_heart_rate",
        "BodyMass": "weight", "LeanBodyMass": "lean_body_mass", "BodyFatPercentage": "body_fat", "BodyMassIndex": "bmi",
        "OxygenSaturation": "blood_oxygen", "NumberOfTimesFallen": "falls", "NumberOfAlcoholicBeverages": "alcoholic_drinks",
        "DietaryEnergyConsumed": "dietary_energy", "UVExposure": "uv_exposure", "SleepAnalysis": "sleep", "MindfulSession": "mindful_session",
        "AudioExposureEvent": "loud_environment_event",
    ]

    /// Other names agents are likely to try.
    private static let aliases = [
        "steps": ["step_count"], "active_energy": ["calories", "calories_burned", "active_calories", "move"], "resting_energy": ["basal_energy", "resting_calories"],
        "walking_running_distance": ["distance", "walking_distance", "running_distance"], "exercise_time": ["exercise", "exercise_minutes"],
        "hrv_sdnn": ["hrv", "heart_rate_variability"], "heart_rate": ["hr", "pulse", "bpm"], "resting_heart_rate": ["rhr"], "vo2_max": ["cardio_fitness"],
        "weight": ["body_weight", "mass"], "blood_oxygen": ["spo2", "oxygen"], "sleep": ["sleep_stages"], "respiratory_rate": ["breathing_rate"],
        "sleeping_wrist_temperature": ["wrist_temperature"], "dietary_water": ["water", "hydration"], "dietary_caffeine": ["caffeine"],
        "dietary_protein": ["protein"], "dietary_carbohydrates": ["carbs", "carbohydrates"], "dietary_fat_total": ["fat"], "dietary_energy": ["calories_eaten", "food_energy"],
        "mindful_session": ["mindfulness", "mindful_minutes", "meditation"], "time_in_daylight": ["daylight"], "flights_climbed": ["floors", "stairs"],
        "ecg": ["electrocardiogram", "electrocardiograms"], "activity_rings": ["rings", "activity_summary"], "state_of_mind": ["mood", "emotions"],
        "medication_doses": ["doses"], "workouts": ["workout"], "environmental_audio_exposure": ["noise"], "blood_glucose": ["glucose"],
    ]

    /// "RunningGroundContactTime" → "running_ground_contact_time"; Apple's own prefix goes.
    static func snake(_ identifier: String) -> String {
        var text = identifier.hasPrefix("Apple") ? String(identifier.dropFirst(5)) : identifier
        for (pattern, template) in [("([a-z0-9])([A-Z])", "$1_$2"), ("([A-Z]+)([A-Z][a-z])", "$1_$2")] {
            text = text.replacingOccurrences(of: pattern, with: template, options: .regularExpression)
        }
        return text.lowercased()
    }

    static func normalised(_ text: String) -> String { String(text.lowercased().unicodeScalars.filter(CharacterSet.alphanumerics.contains)) }

    // MARK: The catalogue

    static let all: [HealthType] = {
        var types: [HealthType] = []
        for (group, unit, label, identifiers) in quantities {
            for identifier in identifiers.split(separator: " ").map(String.init) {
                guard let type = HKObjectType.quantityType(forIdentifier: .init(rawValue: "HKQuantityTypeIdentifier" + identifier)) else { continue }
                types.append(HealthType(
                    name: renamed[identifier] ?? snake(identifier), identifier: identifier, group: group, kind: .quantity, objectType: type,
                    unit: unit == "glucose" ? HKUnit.moleUnit(with: .milli, molarMass: HKUnitMolarMassBloodGlucose).unitDivided(by: .liter()) : HKUnit(from: unit),
                    label: label, scale: unit == "%" ? 100 : 1
                ))
            }
        }
        for (group, values, identifiers) in categories {
            for identifier in identifiers.split(separator: " ").map(String.init) {
                guard let type = HKObjectType.categoryType(forIdentifier: .init(rawValue: "HKCategoryTypeIdentifier" + identifier)) else { continue }
                types.append(HealthType(name: renamed[identifier] ?? snake(identifier), identifier: identifier, group: group, kind: .category, objectType: type, values: values))
            }
        }
        for (name, group, type) in records {
            types.append(HealthType(name: name, identifier: name, group: group, kind: .record, objectType: type))
        }
        return types
    }()

    /// Data with a shape of its own, returned as records instead of numbers.
    private static let records: [(String, String, HKObjectType)] = [
        ("workouts", "activity", .workoutType()),
        ("activity_rings", "activity", .activitySummaryType()),
        ("blood_pressure", "heart", HKCorrelationType(.bloodPressure)),
        ("ecg", "heart", .electrocardiogramType()),
        ("heartbeat_series", "heart", HKSeriesType.heartbeat()),
        ("state_of_mind", "mindfulness", .stateOfMindType()),
        ("gad7", "mindfulness", HKScoredAssessmentType(.GAD7)),
        ("phq9", "mindfulness", HKScoredAssessmentType(.PHQ9)),
        ("food", "nutrition", HKCorrelationType(.food)),
        ("medications", "medications", .userAnnotatedMedicationType()),
        ("medication_doses", "medications", .medicationDoseEventType()),
        ("audiogram", "hearing", .audiogramSampleType()),
        ("vision_prescriptions", "vision", .visionPrescriptionType()),
    ]

    /// Types iOS asks about one item at a time (each medication, each prescription), not in the main Health sheet.
    static let askedPerItem: Set<String> = ["medications", "medication_doses", "vision_prescriptions"]
    static var characteristics: Set<HKObjectType> {
        var types: Set<HKObjectType> = []
        for identifier in ["DateOfBirth", "BiologicalSex", "BloodType", "FitzpatrickSkinType", "WheelchairUse", "ActivityMoveMode", "ReferenceSex"] {
            if let type = HKObjectType.characteristicType(forIdentifier: .init(rawValue: "HKCharacteristicTypeIdentifier" + identifier)) { types.insert(type) }
        }
        return types
    }

    /// Everything the main Health sheet asks for. A correlation (food, blood pressure) is covered by the types inside it.
    static let readTypes: Set<HKObjectType> = {
        var types = Set(all.filter { askedPerItem.contains($0.name) == false && ($0.objectType is HKCorrelationType) == false }.map(\.objectType))
        types.insert(HKSeriesType.workoutRoute())
        return types.union(characteristics)
    }()

    private static let index: [String: HealthType] = {
        var index: [String: HealthType] = [:]
        for type in all {
            let prefixes = type.kind == .quantity ? ["", "HKQuantityTypeIdentifier"] : type.kind == .category ? ["", "HKCategoryTypeIdentifier"] : [""]
            for key in [type.name] + (aliases[type.name] ?? []) + prefixes.map({ $0 + type.identifier }) {
                let key = normalised(key)
                if index[key] == nil { index[key] = type }
            }
        }
        return index
    }()

    static func named(_ name: String) -> HealthType { index[normalised(name)]! }

    static func find(_ query: String) throws -> HealthType {
        let key = normalised(query)
        if let type = index[key] { return type }
        var close = key.count < 3 ? [] : all.map(\.name).filter { normalised($0).contains(key) || key.contains(normalised($0)) }
        if close.isEmpty { close = all.map { ($0.name, distance(normalised($0.name), key)) }.filter { $0.1 <= max(1, key.count / 4) }.sorted { $0.1 < $1.1 }.map(\.0) }
        let hint = close.isEmpty ? "list_health_data shows every type with data." : "Did you mean \(close.prefix(6).joined(separator: ", "))?"
        throw CommandError.invalid("There's no health data type “\(query.prefix(60))”. \(hint)")
    }

    /// How many letters differ, for guessing what a mistyped name meant.
    private static func distance(_ a: String, _ b: String) -> Int {
        let b = Array(b)
        var row = Array(0...b.count)
        for (i, letter) in a.enumerated() {
            var last = row[0]
            row[0] = i + 1
            for j in b.indices {
                let change = last + (letter == b[j] ? 0 : 1)
                last = row[j + 1]
                row[j + 1] = min(change, row[j] + 1, last + 1)
            }
        }
        return row[b.count]
    }

    static func type(for object: HKObjectType) -> HealthType? { all.first { $0.objectType == object } }

    // MARK: Workout activities

    private static let activityNames: [UInt: String] = {
        let names = "american_football archery australian_football badminton baseball basketball bowling boxing climbing cricket cross_training curling cycling dance dance_inspired_training elliptical equestrian_sports fencing fishing functional_strength_training golf gymnastics handball hiking hockey hunting lacrosse martial_arts mind_and_body mixed_metabolic_cardio paddle_sports play preparation_and_recovery racquetball rowing rugby running sailing skating_sports snow_sports soccer softball squash stair_climbing surfing_sports swimming table_tennis tennis track_and_field traditional_strength_training volleyball walking water_fitness water_polo water_sports wrestling yoga barre core_training cross_country_skiing downhill_skiing flexibility hiit jump_rope kickboxing pilates snowboarding stairs step_training wheelchair_walk_pace wheelchair_run_pace tai_chi mixed_cardio hand_cycling disc_sports fitness_gaming cardio_dance social_dance pickleball cooldown"
            .split(separator: " ").enumerated().map { (UInt($0.offset + 1), String($0.element)) }
        return Dictionary(uniqueKeysWithValues: names + [(82, "swim_bike_run"), (83, "transition"), (84, "underwater_diving"), (3000, "other")])
    }()

    static func name(of activity: HKWorkoutActivityType) -> String { activityNames[activity.rawValue] ?? "activity_\(activity.rawValue)" }

    /// Activities matching what an agent calls them: "run" finds running, "strength" both kinds of strength training.
    static func activities(matching query: String) throws -> [HKWorkoutActivityType] {
        let synonyms = ["run": "running", "jog": "running", "jogging": "running", "walk": "walking", "bike": "cycling", "biking": "cycling", "ride": "cycling", "swim": "swimming", "hike": "hiking", "football": "soccer", "gym": "strength", "weights": "strength", "weightlifting": "strength", "highintensityintervaltraining": "hiit", "highintensity": "hiit", "row": "rowing", "dancing": "dance"]
        let key = normalised(query)
        let wanted = normalised(synonyms[key] ?? key)
        let exact = activityNames.filter { normalised($0.value) == wanted }
        let found = (exact.isEmpty ? activityNames.filter { wanted.count > 2 && normalised($0.value).contains(wanted) } : exact).keys.sorted()
        guard found.isEmpty == false else {
            throw CommandError.invalid("There's no workout activity “\(query.prefix(60))”. Examples: running, walking, cycling, swimming, hiking, functional_strength_training, hiit, yoga, soccer, rowing.")
        }
        return found.compactMap { HKWorkoutActivityType(rawValue: $0) }
    }
}
