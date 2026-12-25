import Foundation
import HealthKit

/// Health data that isn't a number over time: ECGs, moods, meals, medication doses, hearing tests, prescriptions.
enum HealthRecords {
    static func read(_ type: HealthType, _ range: HealthRange, _ sources: Set<HKSource>?, _ limit: Int, _ details: Bool, into item: inout [String: Any]) async throws {
        switch type.name {
        case "workouts":
            item["note"] = "Use get_workouts and get_workout for these."
            return
        case "activity_rings":
            let days = try await HealthReader.rings(range)
            item["records"] = Array(days.suffix(limit).reversed())
            return
        case "medications":
            item["records"] = try await HealthReader.medications().prefix(limit).map(describe)
            return
        default: break
        }
        guard let sampleType = type.sampleType else { return }
        let found = try await HealthReader.samples(sampleType, HealthReader.from(sources, range.predicate), limit: limit)
        let medications: [HKHealthConceptIdentifier: String] = type.name == "medication_doses"
            ? Dictionary(try await HealthReader.medications().map { ($0.medication.identifier, name($0)) }, uniquingKeysWith: { first, _ in first }) : [:]
        var records: [[String: Any]] = []
        for sample in found {
            var record: [String: Any] = ["start": HealthFormat.second(sample.startDate)]
            if sample.endDate.timeIntervalSince(sample.startDate) >= 1 { record["end"] = HealthFormat.second(sample.endDate) }
            // Waveforms are long: only the first few, and only when asked for.
            try await fill(&record, sample, medications, details: details && records.count < 5)
            if details { record.put("metadata", HealthFormat.metadata(sample.metadata)) }
            record["source"] = HealthReader.source(sample)
            records.append(record)
        }
        item["records"] = records
        HealthReader.page(found, limit, into: &item)
        if ["ecg", "heartbeat_series"].contains(type.name), details == false, found.isEmpty == false {
            item["note"] = "details: true adds \(type.name == "ecg" ? "the waveform" : "every beat") for the newest five."
        }
    }

    private static func fill(_ record: inout [String: Any], _ sample: HKSample, _ medications: [HKHealthConceptIdentifier: String], details: Bool) async throws {
        let store = HealthAccess.store
        switch sample {
        case let ecg as HKElectrocardiogram:
            let names: [HKElectrocardiogram.Classification: String] = [.sinusRhythm: "sinus_rhythm", .atrialFibrillation: "atrial_fibrillation", .inconclusiveLowHeartRate: "inconclusive_low_heart_rate", .inconclusiveHighHeartRate: "inconclusive_high_heart_rate", .inconclusivePoorReading: "inconclusive_poor_reading", .inconclusiveOther: "inconclusive", .unrecognized: "unrecognized"]
            record["classification"] = names[ecg.classification] ?? "not_set"
            record.put("avg_heart_rate", ecg.averageHeartRate.map { HealthFormat.number($0.doubleValue(for: HKUnit(from: "count/min"))) })
            if ecg.symptomsStatus != .notSet { record["symptoms"] = ecg.symptomsStatus == .present }
            let hertz = ecg.samplingFrequency?.doubleValue(for: .hertz())
            record.put("sampling_hz", hertz.map(HealthFormat.number))
            guard details else { return }
            record["microvolts"] = try await HealthAccess.read(or: []) { () -> [Int] in
                var values: [Int] = []
                for try await point in HKElectrocardiogramQueryDescriptor(ecg).results(for: store) {
                    if let volts = point.quantity(for: .appleWatchSimilarToLeadI)?.doubleValue(for: .volt()) { values.append(Int((volts * 1e6).rounded())) }
                }
                return values
            }
        case let series as HKHeartbeatSeriesSample:
            record["beats"] = series.count
            guard details else { return }
            record["seconds_from_start"] = try await HealthAccess.read(or: []) { () -> [Double] in
                var times: [Double] = []
                for try await beat in HKHeartbeatSeriesQueryDescriptor(series).results(for: store) { times.append((beat.timeIntervalSinceStart * 1000).rounded() / 1000) }
                return times
            }
        case let mood as HKStateOfMind:
            record["kind"] = mood.kind == .dailyMood ? "daily_mood" : "momentary_emotion"
            record["valence"] = HealthFormat.number(mood.valence)
            let feelings = ["very_unpleasant", "unpleasant", "slightly_unpleasant", "neutral", "slightly_pleasant", "pleasant", "very_pleasant"]
            if feelings.indices.contains(mood.valenceClassification.rawValue - 1) { record["feeling"] = feelings[mood.valenceClassification.rawValue - 1] }
            let labels = "amazed amused angry anxious ashamed brave calm content disappointed discouraged disgusted embarrassed excited frustrated grateful guilty happy hopeless irritated jealous joyful lonely passionate peaceful proud relieved sad scared stressed surprised worried annoyed confident drained hopeful indifferent overwhelmed satisfied".split(separator: " ").map(String.init)
            let about = "community current_events dating education family fitness friends health hobbies identity money partner self_care spirituality tasks travel work weather".split(separator: " ").map(String.init)
            record["emotions"] = mood.labels.compactMap { labels.indices.contains($0.rawValue - 1) ? labels[$0.rawValue - 1] : nil }
            record["about"] = mood.associations.compactMap { about.indices.contains($0.rawValue - 1) ? about[$0.rawValue - 1] : nil }
        case let assessment as HKGAD7Assessment:
            record["score"] = assessment.score
            record.put("risk", risk(assessment.risk.rawValue, ["none_to_minimal", "mild", "moderate", "severe"]))
            if details { record["answers"] = assessment.answers.map(\.rawValue) }
        case let assessment as HKPHQ9Assessment:
            record["score"] = assessment.score
            record.put("risk", risk(assessment.risk.rawValue, ["none_to_minimal", "mild", "moderate", "moderately_severe", "severe"]))
            if details { record["answers"] = assessment.answers.map(\.rawValue) }
        case let correlation as HKCorrelation:
            if correlation.correlationType == HKCorrelationType(.bloodPressure) {
                for part in correlation.objects {
                    guard let part = part as? HKQuantitySample else { continue }
                    let value = HealthFormat.number(part.quantity.doubleValue(for: .millimeterOfMercury()))
                    record[part.quantityType == HKQuantityType(.bloodPressureSystolic) ? "systolic" : "diastolic"] = value
                }
                record["unit"] = "mmHg"
            } else {
                record.put("name", correlation.metadata?[HKMetadataKeyFoodType] as? String)
                var contents: [String: Any] = [:]
                for case let part as HKQuantitySample in correlation.objects {
                    guard let type = HealthCatalog.type(for: part.quantityType) else { continue }
                    contents[type.name] = "\(HealthFormat.number(type.value(part.quantity))) \(type.label)"
                }
                record["contents"] = contents
            }
        case let audiogram as HKAudiogramSample:
            record["unit"] = "dB hearing level (0 is normal, higher is worse)"
            record["points"] = audiogram.sensitivityPoints.map { point -> [String: Any] in
                var item: [String: Any] = ["hz": HealthFormat.number(point.frequency.doubleValue(for: .hertz()))]
                for test in point.tests { item[test.side == .left ? "left" : "right"] = HealthFormat.number(test.sensitivity.doubleValue(for: .decibelHearingLevel())) }
                return item
            }
        case let dose as HKMedicationDoseEvent:
            record["medication"] = medications[dose.medicationConceptIdentifier] ?? "unknown"
            let statuses: [HKMedicationDoseEvent.LogStatus: String] = [.notInteracted: "no_answer", .notificationNotSent: "not_reminded", .snoozed: "snoozed", .taken: "taken", .skipped: "skipped", .notLogged: "not_logged"]
            record["status"] = statuses[dose.logStatus] ?? "unknown"
            record["as_needed"] = dose.scheduleType == .asNeeded
            record.put("scheduled", dose.scheduledDate.map(HealthFormat.minute))
            record.put("dose", dose.doseQuantity.map(HealthFormat.number))
            record.put("scheduled_dose", dose.scheduledDoseQuantity.map(HealthFormat.number))
            record["dose_unit"] = dose.unit.unitString
        case let glasses as HKGlassesPrescription:
            prescription(&record, glasses, "glasses", glasses.rightEye, glasses.leftEye)
        case let contacts as HKContactsPrescription:
            prescription(&record, contacts, "contacts", contacts.rightEye, contacts.leftEye)
            record["brand"] = contacts.brand
        case let prescription as HKVisionPrescription:
            self.prescription(&record, prescription, "other", nil, nil)
        default:
            record["type"] = sample.sampleType.identifier
        }
    }

    private static func risk(_ raw: Int, _ names: [String]) -> String? { names.indices.contains(raw - 1) ? names[raw - 1] : nil }

    private static func prescription(_ record: inout [String: Any], _ prescription: HKVisionPrescription, _ kind: String, _ right: HKLensSpecification?, _ left: HKLensSpecification?) {
        func lens(_ lens: HKLensSpecification) -> [String: Any] {
            var item: [String: Any] = ["sphere": HealthFormat.number(lens.sphere.doubleValue(for: .diopter()))]
            item.put("cylinder", lens.cylinder.map { HealthFormat.number($0.doubleValue(for: .diopter())) })
            item.put("axis_degrees", lens.axis.map { HealthFormat.number($0.doubleValue(for: .degreeAngle())) })
            item.put("add", lens.addPower.map { HealthFormat.number($0.doubleValue(for: .diopter())) })
            return item
        }
        record["kind"] = kind
        record["issued"] = HealthFormat.day(prescription.dateIssued)
        record.put("expires", prescription.expirationDate.map(HealthFormat.day))
        record.put("right_eye", right.map(lens))
        record.put("left_eye", left.map(lens))
    }

    private static func name(_ medication: HKUserAnnotatedMedication) -> String { medication.nickname ?? medication.medication.displayText }

    static func describe(_ medication: HKUserAnnotatedMedication) -> [String: Any] {
        var item: [String: Any] = [
            "name": medication.medication.displayText, "form": medication.medication.generalForm.rawValue,
            "scheduled": medication.hasSchedule, "archived": medication.isArchived,
        ]
        item.put("nickname", medication.nickname)
        return item
    }
}
